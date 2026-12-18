using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using System.Text;
using Newtonsoft.Json;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("NPC Ignore Wounded", "Jack Nova", "1.5.0")]
    [Description("NPCs lose interest in wounded (knocked down) players and go back to their normal behaviour, as if the player was dead. The player stays vulnerable.")]
    public class NPCIgnoreWounded : RustPlugin
    {
        #region Config

        private ConfigData config;

        private class ConfigData
        {
            [JsonProperty("Animals ignore wounded players")]
            public bool IgnoreAnimals = true;

            [JsonProperty("Scientists / human NPCs ignore wounded players")]
            public bool IgnoreHumanNpcs = true;

            [JsonProperty("Make NPCs forget wounded players (AI memory cleanup)")]
            public bool ForgetTarget = true;

            [JsonProperty("Force NPC out of combat/chase state after forgetting")]
            public bool ResetState = true;

            [JsonProperty("Memory cleanup interval (seconds)")]
            public float Interval = 0.1f;

            [JsonProperty("Memory cleanup radius around wounded player (meters)")]
            public float Radius = 50f;

            [JsonProperty("Animals (Gen2 AI): also set targeting cooldown so they can't instantly re-pick the player")]
            public bool AnimalTargetingCooldown = true;

            [JsonProperty("Debug log")]
            public bool Debug = false;

            [JsonProperty("Diagnostic: dump attacker NPC AI structure to log when a player gets knocked down")]
            public bool DumpOnWound = false;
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
                if (config == null) throw new Exception("config is null");
            }
            catch
            {
                PrintWarning("Config is invalid, creating a new one");
                LoadDefaultConfig();
            }
            SaveConfig();
        }

        protected override void SaveConfig() => Config.WriteObject(config, true);

        #endregion

        #region Init

        private Timer forgetTimer;

        private void OnServerInitialized()
        {
            if (config.ForgetTarget)
                forgetTimer = timer.Every(Mathf.Max(0.1f, config.Interval), ForgetTick);
        }

        private void Unload()
        {
            forgetTimer?.Destroy();
        }

        #endregion

        #region Helpers

        private bool IsWoundedPlayer(BaseEntity entity)
        {
            var player = entity as BasePlayer;
            if (player == null || player.IsNpc) return false;
            return player.IsWounded();
        }

        private bool IsRestrainedNpc(BaseEntity entity)
        {
            if (entity == null) return false;

            var player = entity as BasePlayer;
            if (player != null) return player.IsNpc && config.IgnoreHumanNpcs;

            return config.IgnoreAnimals && IsAnimalAI(entity);
        }

        // Non-player AI entities (wolf, boar, bear, stag, etc.). In current Rust they are NOT BaseNpc,
        // so we detect them by class name and, as a fallback, by having an AI brain. Result is cached per type.
        private readonly Dictionary<Type, bool> animalTypeCache = new Dictionary<Type, bool>();

        private bool IsAnimalAI(BaseEntity entity)
        {
            if (entity is BaseNpc) return true;

            var type = entity.GetType();
            bool result;
            if (animalTypeCache.TryGetValue(type, out result)) return result;

            result = false;
            for (var t = type; t != null; t = t.BaseType)
            {
                if (t.Name.IndexOf("Animal", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    t.Name.IndexOf("Npc", StringComparison.OrdinalIgnoreCase) >= 0)
                { result = true; break; }
            }

            if (!result)
            {
                foreach (var comp in entity.GetComponents<MonoBehaviour>())
                {
                    if (comp == null) continue;
                    if (IsBrainType(comp.GetType()) || HasBrainInName(comp.GetType())) { result = true; break; }
                }
            }

            animalTypeCache[type] = result;
            return result;
        }

        #endregion

        #region Hooks

        // NOTE: no damage blocking here - a wounded player stays fully vulnerable.

        private void OnPlayerWound(BasePlayer player, HitInfo info)
        {
            if (player == null || player.IsNpc) return;

            if (config.DumpOnWound)
            {
                var attacker = info?.Initiator;
                if (attacker != null && !(attacker is BasePlayer && !((BasePlayer)attacker).IsNpc) && IsRestrainedNpc(attacker))
                {
                    DumpToLog(attacker, "at knockdown");
                    timer.Once(1f, () => { if (attacker != null && !attacker.IsDestroyed) DumpToLog(attacker, "1s after knockdown"); });
                }
            }

            if (!config.ForgetTarget) return;
            NextTick(() =>
            {
                if (player != null && player.IsWounded())
                    ForgetAround(player);
            });
        }

        // Animals: don't pick a wounded player as a target.
        private object OnNpcTarget(BaseNpc npc, BaseEntity target)
        {
            if (config.IgnoreAnimals && IsWoundedPlayer(target)) return true;
            return null;
        }

        // Animals: don't attack a wounded player.
        private object CanNpcAttack(BaseNpc npc, BaseEntity target)
        {
            if (config.IgnoreAnimals && IsWoundedPlayer(target)) return false;
            return null;
        }

        #endregion

        #region Forget logic

        private void ForgetTick()
        {
            foreach (var player in BasePlayer.activePlayerList)
            {
                if (player == null || player.IsNpc || !player.IsWounded()) continue;
                ForgetAround(player);
            }
        }

        private void ForgetAround(BasePlayer player)
        {
            var list = new List<BaseCombatEntity>();
            Vis.Entities(player.transform.position, config.Radius, list);

            foreach (var entity in list)
            {
                if (entity == null || entity == player) continue;
                if (!IsRestrainedNpc(entity)) continue;
                MakeForget(entity, player);
            }
        }

        private void MakeForget(BaseEntity npc, BasePlayer target)
        {
            try
            {
                foreach (var comp in npc.GetComponents<MonoBehaviour>())
                {
                    if (comp == null) continue;

                    // Gen2 AI (animals: boar, wolf, bear, ...): SenseComponent holds the target
                    if (comp.GetType().Name == "SenseComponent")
                    {
                        int r = ForgetGen2Sense(comp, target);
                        if (r > 0 && config.Debug)
                            Puts($"{npc.ShortPrefabName} (Gen2) forgot {target.displayName} ({r} entries)");
                        continue;
                    }

                    if (!(IsBrainType(comp.GetType()) || HasBrainInName(comp.GetType()))) continue;

                    int removed = 0;

                    // 1) Senses memory (what the NPC currently sees / knows)
                    var senses = GetMemberValue(comp, "Senses");
                    var senseMemory = GetMemberValue(senses, "Memory");
                    if (senseMemory != null)
                        removed += CleanLists(senseMemory, target);

                    // 2) Brain event memory (the actual attack target slot)
                    var events = GetMemberValue(comp, "Events");
                    var eventMemory = GetMemberValue(events, "Memory");
                    var entityStore = GetMemberValue(eventMemory, "Entity");
                    if (entityStore != null)
                        removed += ClearEntitySlots(entityStore, target);

                    // 3) Kick NPC out of combat/chase so it goes back to normal life
                    if (removed > 0 && config.ResetState)
                        SwitchOutOfCombat(comp);

                    if (removed > 0 && config.Debug)
                        Puts($"{npc.ShortPrefabName} forgot {target.displayName} ({removed} entries)");
                }
            }
            catch (Exception ex)
            {
                if (config.Debug) PrintWarning($"MakeForget error: {ex.Message}");
            }
        }

        // Gen2 SenseComponent: public field "Target" + dictionaries of known entities.
        private int ForgetGen2Sense(object sense, BasePlayer target)
        {
            int removed = 0;

            for (var t = sense.GetType(); t != null && t != typeof(object) && t != typeof(MonoBehaviour); t = t.BaseType)
            {
                foreach (var field in t.GetFields(Flags | BindingFlags.DeclaredOnly))
                {
                    object val;
                    try { val = field.GetValue(sense); } catch { continue; }
                    if (val == null) continue;

                    // current target
                    if (field.Name == "Target" && typeof(BaseEntity).IsAssignableFrom(field.FieldType))
                    {
                        if (ReferenceEquals(val, target))
                        {
                            field.SetValue(sense, null);
                            removed++;
                        }
                        continue;
                    }

                    // known entities / recent attackers / allies
                    var dict = val as IDictionary;
                    if (dict != null && dict.Count > 0)
                    {
                        List<object> toRemove = null;
                        foreach (DictionaryEntry de in dict)
                        {
                            if (RefersTo(de.Key, target))
                            {
                                if (toRemove == null) toRemove = new List<object>();
                                toRemove.Add(de.Key);
                            }
                        }
                        if (toRemove != null)
                        {
                            foreach (var key in toRemove) { dict.Remove(key); removed++; }
                        }
                    }
                }
            }

            if (removed > 0 && config.AnimalTargetingCooldown)
            {
                // "lastTargetTime" = "now" (taken from the component's own clock) keeps the targeting cooldown running
                var tick = GetFieldInfo(sense.GetType(), "_lastTickTime");
                var last = GetFieldInfo(sense.GetType(), "lastTargetTime");
                if (tick != null && last != null)
                {
                    var now = tick.GetValue(sense);
                    if (now != null)
                    {
                        try { last.SetValue(sense, now); } catch { }
                    }
                }
            }

            return removed;
        }

        private static FieldInfo GetFieldInfo(Type type, string name)
        {
            for (var t = type; t != null; t = t.BaseType)
            {
                var f = t.GetField(name, Flags | BindingFlags.DeclaredOnly);
                if (f != null) return f;
            }
            return null;
        }

        private int ClearEntitySlots(object store, BasePlayer target)
        {
            int removed = 0;
            var type = store.GetType();

            var get = type.GetMethod("Get", Flags, null, new[] { typeof(int) }, null);
            MethodInfo set = null;
            foreach (var m in type.GetMethods(Flags))
            {
                if (m.Name != "Set") continue;
                var ps = m.GetParameters();
                if (ps.Length == 2 && ps[1].ParameterType == typeof(int)) { set = m; break; }
            }
            if (get == null || set == null) return 0;

            for (int i = 0; i < 10; i++)
            {
                try
                {
                    var value = get.Invoke(store, new object[] { i }) as BaseEntity;
                    if (value != null && value == target)
                    {
                        set.Invoke(store, new object[] { null, i });
                        removed++;
                    }
                }
                catch { }
            }
            return removed;
        }

        private void SwitchOutOfCombat(object brain)
        {
            var state = GetMemberValue(brain, "CurrentState");
            if (state == null) return;

            string stateName = state.GetType().Name;
            if (stateName.IndexOf("Combat", StringComparison.OrdinalIgnoreCase) < 0 &&
                stateName.IndexOf("Chase", StringComparison.OrdinalIgnoreCase) < 0 &&
                stateName.IndexOf("Attack", StringComparison.OrdinalIgnoreCase) < 0)
                return;

            MethodInfo switchMethod = null;
            foreach (var m in brain.GetType().GetMethods(Flags))
            {
                if (m.Name != "SwitchToState") continue;
                var ps = m.GetParameters();
                if (ps.Length >= 1 && ps[0].ParameterType.IsEnum) { switchMethod = m; break; }
            }
            if (switchMethod == null) return;

            var enumType = switchMethod.GetParameters()[0].ParameterType;
            var names = Enum.GetNames(enumType);
            string pick = Array.IndexOf(names, "Roam") >= 0 ? "Roam" : (Array.IndexOf(names, "Idle") >= 0 ? "Idle" : null);
            if (pick == null) return;

            var args = new object[switchMethod.GetParameters().Length];
            args[0] = Enum.Parse(enumType, pick);
            for (int i = 1; i < args.Length; i++)
                args[i] = args[i] == null && switchMethod.GetParameters()[i].ParameterType == typeof(int) ? -1 : Type.Missing;

            switchMethod.Invoke(brain, args);
        }

        private static bool HasBrainInName(Type type)
        {
            while (type != null)
            {
                if (type.Name.IndexOf("Brain", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                type = type.BaseType;
            }
            return false;
        }

        private static bool IsBrainType(Type type)
        {
            while (type != null)
            {
                if (type.Name.StartsWith("BaseAIBrain", StringComparison.Ordinal)) return true;
                type = type.BaseType;
            }
            return false;
        }

        private const BindingFlags Flags =
            BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        private static object GetMemberValue(object obj, string name)
        {
            if (obj == null) return null;
            for (var t = obj.GetType(); t != null; t = t.BaseType)
            {
                var field = t.GetField(name, Flags | BindingFlags.DeclaredOnly);
                if (field != null) return field.GetValue(obj);

                var prop = t.GetProperty(name, Flags | BindingFlags.DeclaredOnly);
                if (prop != null && prop.GetIndexParameters().Length == 0) return prop.GetValue(obj, null);
            }
            return null;
        }

        private int CleanLists(object memory, BasePlayer target)
        {
            int removed = 0;

            for (var t = memory.GetType(); t != null; t = t.BaseType)
            {
                foreach (var field in t.GetFields(Flags | BindingFlags.DeclaredOnly))
                {
                    var list = field.GetValue(memory) as IList;
                    if (list == null || list.IsFixedSize || list.IsReadOnly) continue;

                    for (int i = list.Count - 1; i >= 0; i--)
                    {
                        if (RefersTo(list[i], target))
                        {
                            list.RemoveAt(i);
                            removed++;
                        }
                    }
                }
            }

            return removed;
        }

        private static bool RefersTo(object item, BasePlayer target)
        {
            if (item == null) return false;
            if (ReferenceEquals(item, target)) return true;

            var entity = item as BaseEntity;
            if (entity != null) return entity == target;

            var inner = GetMemberValue(item, "Entity") as BaseEntity;
            return inner != null && inner == target;
        }

        #endregion

        #region Diagnostics

        private void DumpToLog(BaseEntity entity, string when)
        {
            var sb = new StringBuilder();
            sb.AppendLine($"[{when}]");
            DumpEntity(sb, entity);
            Puts(sb.ToString());
        }

        private static readonly string[] InterestingComponentParts = { "Fsm", "Sense", "Blackboard", "Brain", "Target", "State", "Attack" };

        private void DumpEntity(StringBuilder sb, BaseEntity e)
        {
            sb.AppendLine($"=== NPC dump: {e.ShortPrefabName} ({e.GetType().Name}) ===");

            foreach (var comp in e.GetComponents<MonoBehaviour>())
            {
                if (comp == null || ReferenceEquals(comp, e)) continue;

                var type = comp.GetType();
                bool brainLike = IsBrainType(type) || HasBrainInName(type);
                bool interesting = brainLike;
                if (!interesting)
                {
                    foreach (var part in InterestingComponentParts)
                        if (type.Name.IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0) { interesting = true; break; }
                }
                if (!interesting) continue;

                sb.AppendLine($"Component: {type.FullName}");
                DumpObject(sb, comp, "  ", 0, brainLike ? 3 : 2, null);
                if (!brainLike) DumpMethods(sb, type);
            }

            sb.AppendLine("Entity own fields:");
            DumpObject(sb, e, "  ", 0, 2, typeof(BaseCombatEntity));
        }

        // Admin command: /npcdump       - dumps the AI structure of the nearest recognised NPC to the server log.
        //                /npcdump all   - also lists every non-player combat entity within 40 m.
        [ChatCommand("npcdump")]
        private void CmdDump(BasePlayer player, string command, string[] args)
        {
            if (player == null || !player.IsAdmin) return;

            var visList = new List<BaseCombatEntity>();
            Vis.Entities(player.transform.position, 40f, visList);
            var visSet = new HashSet<BaseEntity>(visList);

            bool listAll = args != null && args.Length > 0 && args[0].ToLower() == "all";

            BaseEntity nearest = null;
            float best = float.MaxValue;
            foreach (var e in visList)
            {
                if (e == null || e == player || !IsRestrainedNpc(e)) continue;
                float d = Vector3.Distance(e.transform.position, player.transform.position);
                if (d < best) { best = d; nearest = e; }
            }

            var sb = new StringBuilder();

            if (listAll || nearest == null)
            {
                sb.AppendLine("=== Candidates within 40 m (non-player, non-building combat entities) ===");
                int count = 0;
                foreach (var net in BaseNetworkable.serverEntities)
                {
                    var e = net as BaseCombatEntity;
                    if (e == null || e == player || e is BasePlayer || e is DecayEntity) continue;
                    float d = Vector3.Distance(e.transform.position, player.transform.position);
                    if (d > 40f) continue;

                    var chain = new List<string>();
                    for (var t = e.GetType(); t != null && t != typeof(object); t = t.BaseType) chain.Add(t.Name);

                    var comps = new List<string>();
                    foreach (var c in e.GetComponents<MonoBehaviour>())
                        if (c != null) comps.Add(c.GetType().Name);

                    sb.AppendLine($"{e.ShortPrefabName} | {d:0.0}m | class: {string.Join(" > ", chain.ToArray())} | " +
                                  $"components: {string.Join(", ", comps.ToArray())} | VisSees={visSet.Contains(e)} | " +
                                  $"recognisedAsNpc={IsRestrainedNpc(e)}");
                    count++;
                }
                if (count == 0) sb.AppendLine("(nothing found)");
                sb.AppendLine();
            }

            if (nearest != null)
                DumpEntity(sb, nearest);

            Puts(sb.ToString());
            player.ChatMessage(nearest != null
                ? $"Dump of {nearest.ShortPrefabName} written to server console/log."
                : "No recognised NPC nearby. Candidate list written to server console/log.");
        }

        private static void DumpMethods(StringBuilder sb, Type type)
        {
            sb.AppendLine("  Methods:");
            for (var t = type; t != null && t != typeof(object) && t != typeof(MonoBehaviour) && t != typeof(Behaviour); t = t.BaseType)
            {
                foreach (var m in t.GetMethods(Flags | BindingFlags.DeclaredOnly))
                {
                    if (m.IsSpecialName || m.Name.StartsWith("<")) continue;
                    var ps = new List<string>();
                    foreach (var prm in m.GetParameters()) ps.Add(prm.ParameterType.Name + " " + prm.Name);
                    sb.AppendLine($"    [{t.Name}] {m.ReturnType.Name} {m.Name}({string.Join(", ", ps.ToArray())})");
                }
            }
        }

        private static string ItemText(object o)
        {
            if (o == null) return "null";
            var be = o as BaseEntity;
            if (be != null) return be.ShortPrefabName;
            return o.ToString();
        }

        private void DumpObject(StringBuilder sb, object obj, string indent, int depth, int maxDepth, Type stopAt)
        {
            if (obj == null || depth >= maxDepth) return;

            for (var t = obj.GetType(); t != null && t != typeof(object) && t != typeof(MonoBehaviour) && t != stopAt; t = t.BaseType)
            {
                foreach (var f in t.GetFields(Flags | BindingFlags.DeclaredOnly))
                {
                    object val;
                    try { val = f.GetValue(obj); } catch { continue; }

                    string text;
                    bool isEnumerable = false;

                    if (val == null) text = "null";
                    else if (val is BaseEntity) text = ItemText(val);
                    else if (val is IEnumerable && !(val is string) && !(val is UnityEngine.Object))
                    {
                        isEnumerable = true;
                        var items = new List<string>();
                        int n = 0;
                        var dict = val as IDictionary;
                        try
                        {
                            if (dict != null)
                            {
                                foreach (DictionaryEntry de in dict)
                                {
                                    if (n++ >= 8) { items.Add("..."); break; }
                                    items.Add($"{ItemText(de.Key)}={ItemText(de.Value)}");
                                }
                            }
                            else
                            {
                                foreach (var it in (IEnumerable)val)
                                {
                                    if (n++ >= 8) { items.Add("..."); break; }
                                    items.Add(ItemText(it));
                                }
                            }
                        }
                        catch { }
                        text = $"{val.GetType().Name} [{string.Join("; ", items.ToArray())}]";
                    }
                    else text = val.ToString();

                    sb.AppendLine($"{indent}{f.FieldType.Name} {f.Name} = {text}");

                    string tn = f.FieldType.Namespace ?? "";
                    bool dive = val != null && !isEnumerable && !f.FieldType.IsPrimitive && !f.FieldType.IsEnum
                                && !(val is string) && !(val is UnityEngine.Object) && !(val is BaseEntity)
                                && !tn.StartsWith("System") && !tn.StartsWith("UnityEngine");
                    if (dive) DumpObject(sb, val, indent + "  ", depth + 1, maxDepth, null);
                }
            }
        }

        #endregion
    }
}