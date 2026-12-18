using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("PanelTools", "Jack Nova", "1.1.0")]
    [Description("Команды для веб-панели: лечение, сон, очистка инвентаря, каталог предметов, журнал событий игроков (вход, выход, чат, убийства). Вызываются через RCON")]
    class PanelTools : RustPlugin
    {
        const int PageSize = 150;
        List<object[]> catalog;

        bool Allowed(ConsoleSystem.Arg arg)
        {
            // только RCON, консоль сервера или администратор
            return arg.Connection == null || arg.IsAdmin;
        }

        BasePlayer Find(ConsoleSystem.Arg arg, out string error)
        {
            error = null;
            var id = arg.GetString(0, "");
            ulong uid;
            if (!ulong.TryParse(id, out uid)) { error = "error: нужен SteamID64"; return null; }
            var p = BasePlayer.FindByID(uid) ?? BasePlayer.FindSleeping(uid);
            if (p == null) error = "error: игрок не найден (" + id + ")";
            return p;
        }


        // ---------- Журнал событий игроков для вкладки «История» ----------
        // Плагин складывает события в кольцевой буфер (на время работы сервера), панель забирает их командой paneltools.events <после_номера>.
        // Команды чата (начинаются с «/») не записываются: в них могут быть пароли и коды.
        const ulong SteamIdBase = 76561197960265728UL;
        const int EvCap = 5000, EvBatch = 400;
        readonly List<Dictionary<string, object>> evs = new List<Dictionary<string, object>>();
        long evSeq, evBoot;

        static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        void Init() { evBoot = NowMs(); }

        void OnServerInitialized()
        {
            foreach (var p in BasePlayer.activePlayerList) AddJoin(p);   // кто уже на сервере к моменту загрузки плагина
        }

        static string ColName(int i)
        {
            return i < 26 ? ((char)(65 + i)).ToString() : ((char)(64 + i / 26)).ToString() + ((char)(65 + i % 26)).ToString();
        }

        // Квадрат сетки карты (тот же расчёт, что в WebMap)
        static string Cell(Vector3 p)
        {
            try
            {
                float size = TerrainMeta.Size.x; const float G = 146.3f;
                int c = (int)Math.Floor((p.x + size / 2f) / G), r = (int)Math.Floor((size / 2f - p.z) / G), n = (int)Math.Floor(size / G);
                if (c < 0 || r < 0 || c >= n || r >= n) return "";
                return ColName(c) + r;
            }
            catch { return ""; }
        }

        void AddEv(Dictionary<string, object> e)
        {
            e["s"] = ++evSeq;
            e["ts"] = NowMs();
            evs.Add(e);
            if (evs.Count > EvCap) evs.RemoveRange(0, evs.Count - EvCap + 500);
        }

        Dictionary<string, object> PlayerEv(string kind, BasePlayer p)
        {
            var d = new Dictionary<string, object>();
            d["k"] = kind; d["id"] = p.UserIDString; d["n"] = p.displayName;
            return d;
        }

        void SetPos(Dictionary<string, object> d, Vector3 pos)
        {
            if (pos == Vector3.zero) return;   // у нового игрока позиции ещё нет
            d["x"] = (int)pos.x; d["z"] = (int)pos.z; d["g"] = Cell(pos);
        }

        void AddJoin(BasePlayer p)
        {
            try
            {
                var d = PlayerEv("j", p);
                try { var ip = p.net != null && p.net.connection != null ? p.net.connection.ipaddress : null; if (!string.IsNullOrEmpty(ip)) d["ip"] = ip.Contains(":") ? ip.Substring(0, ip.LastIndexOf(':')) : ip; } catch { }
                SetPos(d, p.transform.position);
                AddEv(d);
            }
            catch { }
        }

        void OnPlayerConnected(BasePlayer player) { if (player != null) AddJoin(player); }

        void OnPlayerDisconnected(BasePlayer player, string reason)
        {
            try
            {
                if (player == null) return;
                var d = PlayerEv("l", player);
                if (!string.IsNullOrEmpty(reason)) d["r"] = reason;
                SetPos(d, player.transform.position);
                AddEv(d);
            }
            catch { }
        }

        void OnPlayerChat(BasePlayer player, string message, ConVar.Chat.ChatChannel channel)
        {
            try
            {
                if (player == null || string.IsNullOrEmpty(message) || message.StartsWith("/")) return;
                var d = PlayerEv("c", player);
                d["m"] = message.Length > 300 ? message.Substring(0, 300) : message;
                d["ch"] = channel.ToString();
                AddEv(d);
            }
            catch { }
        }

        static bool RealPlayer(BasePlayer p) { return p != null && p.userID >= SteamIdBase; }

        static bool IsMob(BaseCombatEntity e)
        {
            if (e is BaseNpc || e is BaseHelicopter) return true;
            var pn = e.PrefabName;
            return pn != null && (pn.Contains("rust.ai/agents/") || pn.Contains("bradley"));
        }

        static string WeaponOf(HitInfo info)
        {
            try
            {
                if (info == null) return "";
                var it = info.Weapon != null ? info.Weapon.GetItem() : null;
                if (it != null && it.info != null && it.info.displayName != null) return it.info.displayName.english;
                if (info.WeaponPrefab != null) return info.WeaponPrefab.ShortPrefabName;
            }
            catch { }
            return "";
        }

        void OnEntityDeath(BaseCombatEntity entity, HitInfo info)
        {
            try
            {
                if (entity == null) return;
                var victim = entity as BasePlayer;
                var attacker = info != null ? info.InitiatorPlayer : null;
                bool vReal = RealPlayer(victim), aReal = RealPlayer(attacker);
                string w = WeaponOf(info);
                if (aReal && entity != attacker && (victim != null || IsMob(entity)))
                {
                    var d = PlayerEv("k", attacker);
                    d["t"] = vReal ? victim.displayName : (entity.ShortPrefabName ?? "?");
                    d["tp"] = vReal ? "p" : "n";
                    if (w != "") d["w"] = w;
                    AddEv(d);
                }
                if (vReal)
                {
                    var d = PlayerEv("d", victim);
                    string killer = null; string bt = "n";
                    if (aReal && attacker != victim) { killer = attacker.displayName; bt = "p"; }
                    else if (info != null && info.Initiator != null && info.Initiator != victim) killer = info.Initiator.ShortPrefabName;
                    if (killer == null)
                    {
                        try { killer = info != null && info.damageTypes != null ? info.damageTypes.GetMajorityDamageType().ToString() : ""; } catch { killer = ""; }
                        bt = "x";   // не убийца, а причина (падение, голод, холод...)
                    }
                    d["by"] = killer; d["bt"] = bt;
                    if (w != "") d["w"] = w;
                    SetPos(d, victim.transform.position);
                    AddEv(d);
                }
            }
            catch { }
        }

        [ConsoleCommand("paneltools.events")]
        void CmdEvents(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            long since = 0; long.TryParse(arg.GetString(0, "0"), out since);
            var list = new List<Dictionary<string, object>>();
            foreach (var e in evs) { if ((long)e["s"] > since) { list.Add(e); if (list.Count >= EvBatch) break; } }
            long last = list.Count > 0 ? (long)list[list.Count - 1]["s"] : since;
            bool more = evs.Count > 0 && (long)evs[evs.Count - 1]["s"] > last;
            arg.ReplyWith(JsonConvert.SerializeObject(new { boot = evBoot, last, more, ev = list }));
        }

        [ConsoleCommand("paneltools.ping")]
        void CmdPing(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            arg.ReplyWith("paneltools ok " + Version);
        }

        [ConsoleCommand("paneltools.heal")]
        void CmdHeal(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            string err; var p = Find(arg, out err);
            if (p == null) { arg.ReplyWith(err); return; }
            if (p.IsWounded()) p.StopWounded();
            p.health = p.MaxHealth();
            var m = p.metabolism;
            if (m != null)
            {
                m.calories.value = m.calories.max;
                m.hydration.value = m.hydration.max;
                m.bleeding.value = 0f;
                m.radiation_level.value = 0f;
                m.radiation_poison.value = 0f;
                m.poison.value = 0f;
                m.temperature.value = 20f;
            }
            p.SendNetworkUpdateImmediate();
            arg.ReplyWith("ok: " + p.displayName + " вылечен");
        }

        [ConsoleCommand("paneltools.sleep")]
        void CmdSleep(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            string err; var p = Find(arg, out err);
            if (p == null) { arg.ReplyWith(err); return; }
            if (p.IsSleeping()) { arg.ReplyWith("ok: " + p.displayName + " уже спит"); return; }
            if (p.IsWounded()) p.StopWounded();
            p.StartSleeping();
            p.SendNetworkUpdateImmediate();
            arg.ReplyWith("ok: " + p.displayName + " уложен спать");
        }

        [ConsoleCommand("paneltools.clearinv")]
        void CmdClearInv(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            string err; var p = Find(arg, out err);
            if (p == null) { arg.ReplyWith(err); return; }
            p.inventory.Strip();
            arg.ReplyWith("ok: инвентарь " + p.displayName + " очищен");
        }

        // Каталог предметов страницами: paneltools.items 0, 1, 2 ... Ответ: {"i":0,"n":7,"d":[[shortname,имя,категория],...]}
        [ConsoleCommand("paneltools.items")]
        void CmdItems(ConsoleSystem.Arg arg)
        {
            if (!Allowed(arg)) return;
            if (catalog == null)
            {
                catalog = ItemManager.itemList
                    .Where(d => d != null && !string.IsNullOrEmpty(d.shortname))
                    .OrderBy(d => d.category.ToString()).ThenBy(d => d.displayName.english)
                    .Select(d => new object[] { d.shortname, d.displayName.english, d.category.ToString() }).ToList();
            }
            int i = arg.GetInt(0, 0), n = (catalog.Count + PageSize - 1) / PageSize;
            if (i < 0 || i >= n) { arg.ReplyWith("error: страница"); return; }
            arg.ReplyWith(JsonConvert.SerializeObject(new { i, n, d = catalog.Skip(i * PageSize).Take(PageSize) }));
        }
    }
}
