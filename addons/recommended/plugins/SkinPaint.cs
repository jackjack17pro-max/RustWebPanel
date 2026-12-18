using System.Collections.Generic;
using System.IO;
using Newtonsoft.Json;
using Oxide.Core;
using Oxide.Core.Configuration;
using Oxide.Core.Plugins;
using Oxide.Game.Rust.Cui;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("SkinPaint", "Jack Nova", "1.3.0")]
    [Description("Spray can: RMB opens a skin menu and selects a skin, LMB repaints the object you look at (skins taken from the Skins plugin config)")]
    class SkinPaint : RustPlugin
    {
        #region Fields

        private const string PermUse = "skinpaint.use";
        private const string PermAdmin = "skinpaint.admin";
        private const string PanelName = "SkinPaint_Panel";
        private const string WindowName = "SkinPaint_Window";

        private const int Columns = 6;
        private const int Rows = 4;
        private const int PageSize = Columns * Rows;

        private ConfigData config;

        // shortname -> list of skins (Skins.json + extra skins from our own config)
        private readonly Dictionary<string, List<SkinInfo>> allSkins = new Dictionary<string, List<SkinInfo>>();
        private readonly Dictionary<string, HashSet<ulong>> seenSkins = new Dictionary<string, HashSet<ulong>>();

        // prefab id of a placed object -> shortname of the item it was deployed from (built from the game's item list)
        private readonly Dictionary<uint, string> prefabToItem = new Dictionary<uint, string>();

        private readonly Dictionary<ulong, Session> sessions = new Dictionary<ulong, Session>();
        private readonly Dictionary<ulong, float> lastOpen = new Dictionary<ulong, float>();

        // skin currently chosen by each player (0 = reset to default skin)
        private readonly Dictionary<ulong, ulong> selectedSkins = new Dictionary<ulong, ulong>();
        private readonly Dictionary<ulong, float> lastMsg = new Dictionary<ulong, float>();

        private class PendingKill
        {
            public float Time;
            public Vector3 Position;
        }

        private readonly List<PendingKill> pendingDecalKills = new List<PendingKill>();
        private readonly Dictionary<ulong, float> lastSprayTime = new Dictionary<ulong, float>();

        private class Session
        {
            public BaseEntity Entity;
            public string Key;
            public int Page;
        }

        #endregion

        #region Config

        private class SkinInfo
        {
            [JsonProperty("Name")]
            public string Name;

            [JsonProperty("Skin ID")]
            public ulong SkinId;
        }

        private class ConfigData
        {
            [JsonProperty("Max distance to entity")]
            public float MaxDistance = 3f;

            [JsonProperty("Cooldown between menu opens (sec)")]
            public float Cooldown = 1f;

            [JsonProperty("Effect played when an object is painted (empty = none)")]
            public string PaintEffect = "assets/prefabs/deployable/repair bench/effects/skinchange_spraypaint.prefab";

            [JsonProperty("Skins plugin config file name (in oxide/config)")]
            public string SkinsFileName = "Skins.json";

            [JsonProperty("Extra skins by item shortname (added on top of Skins.json)")]
            public Dictionary<string, List<SkinInfo>> ExtraSkins = new Dictionary<string, List<SkinInfo>>();
        }

        // Structure of the Skins plugin config (only the parts we need)
        private class SkinsFileData
        {
            [JsonProperty("Skins")]
            public List<SkinsFileEntry> Skins;
        }

        private class SkinsFileEntry
        {
            [JsonProperty("Item Shortname")]
            public string Shortname;

            [JsonProperty("Skins")]
            public List<ulong> Skins;
        }

        protected override void LoadDefaultConfig()
        {
            config = new ConfigData();
            SaveConfig();
        }

        protected override void LoadConfig()
        {
            base.LoadConfig();
            try
            {
                config = Config.ReadObject<ConfigData>();
                if (config == null) throw new System.Exception("empty config");
                if (config.ExtraSkins == null) config.ExtraSkins = new Dictionary<string, List<SkinInfo>>();
                if (string.IsNullOrEmpty(config.SkinsFileName)) config.SkinsFileName = "Skins.json";
            }
            catch
            {
                PrintWarning("Config is invalid, creating a new one");
                LoadDefaultConfig();
            }
        }

        protected override void SaveConfig() => Config.WriteObject(config, true);

        #endregion

        #region Oxide Hooks

        private void Init()
        {
            permission.RegisterPermission(PermUse, this);
            permission.RegisterPermission(PermAdmin, this);
        }

        private void OnServerInitialized()
        {
            BuildPrefabMap();
            BuildSkinCache();
        }

        private void OnPluginLoaded(Plugin plugin)
        {
            if (plugin != null && plugin.Name == "Skins") BuildSkinCache();
        }

        private void Unload()
        {
            foreach (var player in BasePlayer.activePlayerList)
            {
                CuiHelper.DestroyUi(player, PanelName);
            }
        }

        private void OnPlayerDisconnected(BasePlayer player)
        {
            if (player == null) return;
            sessions.Remove(player.userID);
            lastOpen.Remove(player.userID);
            selectedSkins.Remove(player.userID);
            lastMsg.Remove(player.userID);
        }

        private void OnPlayerInput(BasePlayer player, InputState input)
        {
            if (player == null || input == null) return;

            var item = player.GetActiveItem();
            bool holdingCan = item != null && item.info != null && item.info.shortname == "spraycan";

            // The menu is open but the player put the spray can away: close it
            if (!holdingCan && sessions.ContainsKey(player.userID))
            {
                CloseUi(player);
                return;
            }

            // LMB with the can: repaint the object we look at (doors never trigger the vanilla spray, so we use the input itself)
            if (holdingCan && input.WasJustPressed(BUTTON.FIRE_PRIMARY) && !sessions.ContainsKey(player.userID)
                && permission.UserHasPermission(player.UserIDString, PermUse))
            {
                TryPaint(player, item);
                return;
            }

            if (!input.WasJustPressed(BUTTON.FIRE_SECONDARY)) return;
            if (!holdingCan) return;

            float now = Time.realtimeSinceStartup;
            float last;
            if (lastOpen.TryGetValue(player.userID, out last) && now - last < config.Cooldown) return;
            lastOpen[player.userID] = now;

            if (!permission.UserHasPermission(player.UserIDString, PermUse))
            {
                SendReply(player, "SkinPaint: нет права skinpaint.use");
                return;
            }

            var look = GetLookEntity(player);
            if (look == null)
            {
                SendReply(player, "SkinPaint: не вижу объект перед вами (подойдите ближе, до " + config.MaxDistance + " м).");
                return;
            }

            string key;
            var entity = ResolveTarget(look, out key);
            if (entity == null)
            {
                SendReply(player, $"SkinPaint: для «{GetShortname(look)}» (prefab: {look.ShortPrefabName}) нет скинов.");
                return;
            }

            if (player.IsBuildingBlocked(entity.transform.position, entity.transform.rotation, entity.bounds))
            {
                SendReply(player, "Нельзя красить здесь: нет права строительства.");
                return;
            }

            var session = new Session { Entity = entity, Key = key, Page = 0 };
            sessions[player.userID] = session;
            ShowUi(player, session);
        }

        // LMB with the spray can: paint the object in the chosen skin instead of drawing graffiti
        private object OnSprayCreate(SprayCan sc, Vector3 position, Quaternion rotation)
        {
            if (sc == null) return null;
            var player = sc.GetOwnerPlayer();
            if (player == null) return null;
            if (!permission.UserHasPermission(player.UserIDString, PermUse)) return null;

            var look = GetLookEntity(player);
            if (look == null) return null;

            // Object has no skins -> normal graffiti
            string key;
            var entity = ResolveTarget(look, out key);
            if (entity == null) return null;

            // From here on the object is paintable, so the graffiti decal must not stay.
            // We do NOT block the vanilla spray (blocking it left the can stuck on the client);
            // instead the decal is removed right after it spawns (see OnEntitySpawned).
            pendingDecalKills.Add(new PendingKill { Time = Time.realtimeSinceStartup, Position = position });

            lastSprayTime[player.userID] = Time.realtimeSinceStartup;
            return null;
        }

        // Paints the object the player looks at (called on LMB with the spray can)
        private void TryPaint(BasePlayer player, Item item)
        {
            var look = GetLookEntity(player);
            if (look == null) return;

            string key;
            var entity = ResolveTarget(look, out key);
            if (entity == null) return;

            ulong skin;
            if (!selectedSkins.TryGetValue(player.userID, out skin))
            {
                Notify(player, "SkinPaint: сначала выберите скин - ПКМ с баллончиком в руках.");
                return;
            }

            if (skin != 0 && !IsSkinAllowed(key, skin))
            {
                Notify(player, "SkinPaint: выбранный скин не подходит для этого предмета. Выберите другой: ПКМ.");
                return;
            }

            if (player.IsBuildingBlocked(entity.transform.position, entity.transform.rotation, entity.bounds))
            {
                Notify(player, "Нельзя красить здесь: нет права строительства.");
                return;
            }

            if (entity.skinID == skin)
            {
                Notify(player, $"SkinPaint: «{key}» уже в этом скине ({skin})");
                return;
            }

            entity.skinID = skin;
            entity.SendNetworkUpdateImmediate();
            Notify(player, $"SkinPaint: «{key}» ({entity.ShortPrefabName}) покрашен, скин {skin}");

            // The can does not spray on doors, so play a paint effect/sound at the object instead
            if (!string.IsNullOrEmpty(config.PaintEffect))
            {
                Effect.server.Run(config.PaintEffect, entity.transform.position, Vector3.up);
            }

            // Chests make the vanilla spray happen (it already uses paint). Doors don't, so take the paint manually.
            float paintTime = Time.realtimeSinceStartup;
            var can = item != null ? item.GetHeldEntity() as SprayCan : null;
            timer.Once(0.5f, () =>
            {
                float sprayTime;
                if (lastSprayTime.TryGetValue(player.userID, out sprayTime) && sprayTime >= paintTime) return;
                if (item != null && can != null) item.LoseCondition(can.ConditionLossPerSpray);
            });
        }

        // Removes the graffiti decal that the vanilla spray just created on a paintable object
        private void OnEntitySpawned(BaseNetworkable entity)
        {
            if (entity == null || pendingDecalKills.Count == 0) return;
            if (entity.prefabID != 3884356627) return;

            float now = Time.realtimeSinceStartup;
            pendingDecalKills.RemoveAll(p => now - p.Time > 1f);

            var decal = entity as BaseEntity;
            if (decal == null) return;

            for (int i = 0; i < pendingDecalKills.Count; i++)
            {
                if (Vector3.Distance(pendingDecalKills[i].Position, decal.transform.position) < 0.75f)
                {
                    pendingDecalKills.RemoveAt(i);
                    NextTick(() =>
                    {
                        if (decal != null && !decal.IsDestroyed) decal.Kill();
                    });
                    return;
                }
            }
        }

        #endregion

        #region Skin cache

        private void AddSkin(string key, ulong skinId, string name)
        {
            if (string.IsNullOrEmpty(key) || skinId == 0) return;

            HashSet<ulong> seen;
            if (!seenSkins.TryGetValue(key, out seen))
            {
                seen = new HashSet<ulong>();
                seenSkins[key] = seen;
            }
            if (!seen.Add(skinId)) return;

            List<SkinInfo> list;
            if (!allSkins.TryGetValue(key, out list))
            {
                list = new List<SkinInfo>();
                allSkins[key] = list;
            }
            list.Add(new SkinInfo { Name = name, SkinId = skinId });
        }

        private void BuildSkinCache()
        {
            allSkins.Clear();
            seenSkins.Clear();

            int fromFile = 0;
            try
            {
                string path = Path.Combine(Interface.Oxide.ConfigDirectory, config.SkinsFileName);
                var file = new DynamicConfigFile(path);
                if (file.Exists())
                {
                    var data = file.ReadObject<SkinsFileData>();
                    if (data != null && data.Skins != null)
                    {
                        foreach (var entry in data.Skins)
                        {
                            if (entry == null || string.IsNullOrEmpty(entry.Shortname) || entry.Skins == null) continue;
                            foreach (var id in entry.Skins)
                            {
                                AddSkin(entry.Shortname, id, null);
                            }
                        }
                    }
                    foreach (var kv in allSkins) fromFile += kv.Value.Count;
                }
                else
                {
                    PrintWarning($"File {path} not found, only extra skins from the plugin config will be used");
                }
            }
            catch (System.Exception ex)
            {
                PrintError("Failed to read the Skins config: " + ex.Message);
            }

            foreach (var kv in config.ExtraSkins)
            {
                if (kv.Value == null) continue;
                foreach (var s in kv.Value)
                {
                    if (s != null) AddSkin(kv.Key, s.SkinId, s.Name);
                }
            }

            Puts($"Loaded skins for {allSkins.Count} items ({fromFile} skins from {config.SkinsFileName})");
        }

        #endregion

        #region Helpers

        private BaseEntity GetLookEntity(BasePlayer player)
        {
            RaycastHit hit;
            if (!Physics.Raycast(player.eyes.HeadRay(), out hit, config.MaxDistance)) return null;
            return hit.GetEntity();
        }

        // Builds "placed object prefab -> item shortname" from every deployable item of the game.
        // This is what makes beds/sleeping bags, chairs, tables, etc. work: they have no "pickup item".
        private void BuildPrefabMap()
        {
            prefabToItem.Clear();
            foreach (var def in ItemManager.itemList)
            {
                if (def == null) continue;
                var deployable = def.GetComponent<ItemModDeployable>();
                if (deployable == null || deployable.entityPrefab == null) continue;

                string path = deployable.entityPrefab.resourcePath.ToString();
                if (string.IsNullOrEmpty(path)) continue;

                uint id = StringPool.Get(path);
                if (id != 0 && !prefabToItem.ContainsKey(id)) prefabToItem[id] = def.shortname;
            }
            Puts($"Mapped {prefabToItem.Count} deployable prefabs to items");
        }

        private string GetShortname(BaseEntity entity)
        {
            string mapped;
            if (prefabToItem.TryGetValue(entity.prefabID, out mapped)) return mapped;

            var combat = entity as BaseCombatEntity;
            if (combat != null && combat.pickup.itemTarget != null)
            {
                return combat.pickup.itemTarget.shortname;
            }
            return entity.ShortPrefabName;
        }

        // The ray can hit a child part of an object (a door's frame, a bed's mattress...), so walk up to the parent if needed.
        // Returns the entity that should be painted and the key of its skin list, or null if nothing paintable was found.
        private BaseEntity ResolveTarget(BaseEntity entity, out string key)
        {
            key = null;
            for (int i = 0; i < 3 && entity != null; i++)
            {
                key = FindKey(entity);
                if (key != null) return entity;
                entity = entity.GetParentEntity();
            }
            return null;
        }

        // Returns the key that has skins for this entity (item shortname or prefab name), otherwise null
        private string FindKey(BaseEntity entity)
        {
            string a = GetShortname(entity);
            List<SkinInfo> list;
            if (a != null && allSkins.TryGetValue(a, out list) && list.Count > 0) return a;
            string b = entity.ShortPrefabName;
            if (b != null && allSkins.TryGetValue(b, out list) && list.Count > 0) return b;
            return null;
        }

        private bool IsSkinAllowed(string key, ulong skinId)
        {
            foreach (var s in GetSkins(key))
            {
                if (s.SkinId == skinId) return true;
            }
            return false;
        }

        // Chat message with a small delay between repeats (spraying fires many times per second)
        private void Notify(BasePlayer player, string message)
        {
            float now = Time.realtimeSinceStartup;
            float last;
            if (lastMsg.TryGetValue(player.userID, out last) && now - last < 2f) return;
            lastMsg[player.userID] = now;
            SendReply(player, message);
        }

        private List<SkinInfo> GetSkins(string key)
        {
            List<SkinInfo> list;
            if (allSkins.TryGetValue(key, out list)) return list;
            return new List<SkinInfo>();
        }

        #endregion

        #region UI

        private void ShowUi(BasePlayer player, Session session)
        {
            CuiHelper.DestroyUi(player, PanelName);

            var skins = GetSkins(session.Key);
            int pages = Mathf.Max(1, Mathf.CeilToInt(skins.Count / (float)PageSize));
            session.Page = Mathf.Clamp(session.Page, 0, pages - 1);

            var def = ItemManager.FindItemDefinition(session.Key);
            int itemId = def != null ? def.itemid : 0;

            var container = new CuiElementContainer();

            // Full-screen dim layer: it holds the cursor, and a click outside the window closes the menu
            container.Add(new CuiPanel
            {
                Image = { Color = "0 0 0 0.35" },
                RectTransform = { AnchorMin = "0 0", AnchorMax = "1 1" },
                CursorEnabled = true
            }, "Overlay", PanelName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.close", Color = "0 0 0 0" },
                RectTransform = { AnchorMin = "0 0", AnchorMax = "1 1" },
                Text = { Text = "" }
            }, PanelName);

            container.Add(new CuiPanel
            {
                Image = { Color = "0.08 0.08 0.08 0.92" },
                RectTransform = { AnchorMin = "0.25 0.15", AnchorMax = "0.75 0.85" }
            }, PanelName, WindowName);

            container.Add(new CuiLabel
            {
                Text = { Text = $"Покраска: {session.Key}   стр. {session.Page + 1}/{pages}   (скинов: {skins.Count})", FontSize = 18, Align = TextAnchor.MiddleCenter },
                RectTransform = { AnchorMin = "0.02 0.9", AnchorMax = "0.98 0.99" }
            }, WindowName);

            int start = session.Page * PageSize;
            for (int i = 0; i < PageSize; i++)
            {
                int index = start + i;
                if (index >= skins.Count) break;

                int col = i % Columns;
                int row = i / Columns;
                float x0 = 0.02f + col * 0.16f;
                float x1 = x0 + 0.15f;
                float y1 = 0.88f - row * 0.185f;
                float y0 = y1 - 0.175f;

                var skin = skins[index];
                string cell = $"SkinPaint_Cell_{i}";

                container.Add(new CuiPanel
                {
                    Image = { Color = "0.2 0.2 0.2 0.95" },
                    RectTransform = { AnchorMin = $"{x0} {y0}", AnchorMax = $"{x1} {y1}" }
                }, WindowName, cell);

                if (itemId != 0)
                {
                    container.Add(new CuiElement
                    {
                        Name = CuiHelper.GetGuid(),
                        Parent = cell,
                        Components =
                        {
                            new CuiImageComponent { ItemId = itemId, SkinId = skin.SkinId, Color = "1 1 1 1" },
                            new CuiRectTransformComponent { AnchorMin = "0.05 0.05", AnchorMax = "0.95 0.95" }
                        }
                    });
                }

                string label = itemId != 0 ? (string.IsNullOrEmpty(skin.Name) ? "" : skin.Name)
                                           : (string.IsNullOrEmpty(skin.Name) ? skin.SkinId.ToString() : skin.Name);

                container.Add(new CuiButton
                {
                    Button = { Command = $"skinpaint.apply {skin.SkinId}", Color = "0 0 0 0" },
                    RectTransform = { AnchorMin = "0 0", AnchorMax = "1 1" },
                    Text = { Text = label, FontSize = 11, Align = TextAnchor.LowerCenter }
                }, cell);
            }

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.page -5", Color = "0.25 0.25 0.25 0.95" },
                RectTransform = { AnchorMin = "0.03 0.03", AnchorMax = "0.13 0.11" },
                Text = { Text = "<<", FontSize = 16, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.page -1", Color = "0.25 0.25 0.25 0.95" },
                RectTransform = { AnchorMin = "0.15 0.03", AnchorMax = "0.27 0.11" },
                Text = { Text = "<", FontSize = 16, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.apply 0", Color = "0.45 0.3 0.15 0.95" },
                RectTransform = { AnchorMin = "0.29 0.03", AnchorMax = "0.49 0.11" },
                Text = { Text = "Стандарт", FontSize = 14, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.close", Color = "0.5 0.2 0.2 0.95" },
                RectTransform = { AnchorMin = "0.51 0.03", AnchorMax = "0.71 0.11" },
                Text = { Text = "Закрыть", FontSize = 14, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.page 1", Color = "0.25 0.25 0.25 0.95" },
                RectTransform = { AnchorMin = "0.73 0.03", AnchorMax = "0.85 0.11" },
                Text = { Text = ">", FontSize = 16, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            container.Add(new CuiButton
            {
                Button = { Command = "skinpaint.page 5", Color = "0.25 0.25 0.25 0.95" },
                RectTransform = { AnchorMin = "0.87 0.03", AnchorMax = "0.97 0.11" },
                Text = { Text = ">>", FontSize = 16, Align = TextAnchor.MiddleCenter }
            }, WindowName);

            CuiHelper.AddUi(player, container);
        }

        private void CloseUi(BasePlayer player)
        {
            CuiHelper.DestroyUi(player, PanelName);
            sessions.Remove(player.userID);
        }

        #endregion

        #region Console Commands

        [ConsoleCommand("skinpaint.close")]
        private void CmdClose(ConsoleSystem.Arg arg)
        {
            var player = arg.Player();
            if (player == null) return;
            CloseUi(player);
        }

        [ConsoleCommand("skinpaint.page")]
        private void CmdPage(ConsoleSystem.Arg arg)
        {
            var player = arg.Player();
            if (player == null) return;

            Session session;
            if (!sessions.TryGetValue(player.userID, out session)) return;
            if (!arg.HasArgs()) return;

            session.Page += arg.GetInt(0);
            ShowUi(player, session);
        }

        [ConsoleCommand("skinpaint.apply")]
        private void CmdApply(ConsoleSystem.Arg arg)
        {
            var player = arg.Player();
            if (player == null) return;

            Session session;
            if (!sessions.TryGetValue(player.userID, out session)) return;
            if (!permission.UserHasPermission(player.UserIDString, PermUse)) { CloseUi(player); return; }
            if (!arg.HasArgs()) return;

            ulong skinId = arg.GetULong(0);

            // The client could send any number, so only allow 0 (default) or a skin from the list
            if (skinId != 0 && !IsSkinAllowed(session.Key, skinId)) return;

            selectedSkins[player.userID] = skinId;
            CloseUi(player);

            string title = skinId == 0 ? "стандартный (сброс скина)" : skinId.ToString();
            SendReply(player, $"SkinPaint: выбран скин {title}. Наведите балончик на объект и нажмите ЛКМ. Сменить скин: ПКМ.");
        }

        #endregion

        #region Chat Commands

        // /skinpaint add <skinId> [name]   - add an extra skin for the entity you are looking at
        // /skinpaint reload                - re-read Skins.json
        // /skinpaint list                  - show number of skins per item
        [ChatCommand("skinpaint")]
        private void CmdSkinPaint(BasePlayer player, string command, string[] args)
        {
            if (player == null) return;
            if (!permission.UserHasPermission(player.UserIDString, PermAdmin))
            {
                SendReply(player, "Нет прав.");
                return;
            }

            if (args == null || args.Length == 0)
            {
                SendReply(player, "/skinpaint reload - перечитать Skins.json\n/skinpaint list - сколько скинов у каждого предмета\n/skinpaint info - что плагин видит перед вами\n/skinpaint add <skinId> [название] - добавить свой скин для объекта, на который вы смотрите");
                return;
            }

            if (args[0] == "info")
            {
                var look = GetLookEntity(player);
                if (look == null)
                {
                    SendReply(player, "Не вижу объект перед вами.");
                    return;
                }
                string infoKey;
                var target = ResolveTarget(look, out infoKey);
                SendReply(player, $"Объект: {look.ShortPrefabName}\nПредмет: {GetShortname(look)}\nСкины: " +
                    (target == null ? "нет (для этого предмета нет скинов в базе)" : $"{infoKey}, {GetSkins(infoKey).Count} шт." +
                    (target != look ? $", красится родитель {target.ShortPrefabName}" : "")));
                return;
            }

            if (args[0] == "reload")
            {
                BuildPrefabMap();
                BuildSkinCache();
                SendReply(player, $"Скины перечитаны: предметов {allSkins.Count}");
                return;
            }

            if (args[0] == "list")
            {
                foreach (var kv in allSkins)
                {
                    SendReply(player, $"{kv.Key}: {kv.Value.Count}");
                }
                return;
            }

            if (args[0] == "add" && args.Length >= 2)
            {
                ulong skinId;
                if (!ulong.TryParse(args[1], out skinId) || skinId == 0)
                {
                    SendReply(player, "Неверный skin ID.");
                    return;
                }

                var entity = GetLookEntity(player);
                if (entity == null)
                {
                    SendReply(player, "Посмотрите на объект (сундук и т.п.) вблизи.");
                    return;
                }

                string key = GetShortname(entity);
                if (string.IsNullOrEmpty(key))
                {
                    SendReply(player, "Не удалось определить предмет.");
                    return;
                }

                string name = args.Length > 2 ? string.Join(" ", args, 2, args.Length - 2) : null;

                List<SkinInfo> list;
                if (!config.ExtraSkins.TryGetValue(key, out list) || list == null)
                {
                    list = new List<SkinInfo>();
                    config.ExtraSkins[key] = list;
                }
                list.Add(new SkinInfo { Name = name, SkinId = skinId });
                SaveConfig();
                BuildSkinCache();
                SendReply(player, $"Добавлено: {key} -> {skinId}");
                return;
            }

            SendReply(player, "Неизвестная подкоманда.");
        }

        #endregion
    }
}
