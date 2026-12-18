using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using Newtonsoft.Json;
using Oxide.Core;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("ExpandedLoot", "JackNova", "1.1.0")]
    [Description("Adds common and rare items to world loot containers, per-item chance and container rules, keeps vanilla loot, enforces an absolute exclusion list.")]
    class ExpandedLoot : RustPlugin
    {
        private const int CurrentConfigVersion = 2;

        #region Config

        // Per-item rule. Chance == null means "use the general chance"; empty Containers means "default containers of the item's list".
        private class ItemRule
        {
            [JsonProperty("Chance")]
            public float? Chance = null;

            [JsonProperty("Containers")]
            public List<string> Containers = new List<string>();
        }

        private class ConfigData
        {
            [JsonProperty("ConfigVersion")]
            public int ConfigVersion = 0;

            [JsonProperty("Initialized (lists were auto-generated once)")]
            public bool Initialized = false;

            [JsonProperty("CommonItems")]
            public List<string> CommonItems = new List<string>();

            [JsonProperty("RareItems")]
            public List<string> RareItems = new List<string>();

            [JsonProperty("SeasonalCommonItems (used only if SeasonalItemsEnabled)")]
            public List<string> SeasonalCommonItems = new List<string>();

            [JsonProperty("SeasonalRareItems (used only if SeasonalItemsEnabled)")]
            public List<string> SeasonalRareItems = new List<string>();

            [JsonProperty("ExcludedItems (absolute priority, shortName, e.g. scrap)")]
            public List<string> ExcludedItems = new List<string>();

            [JsonProperty("ItemRules")]
            public Dictionary<string, ItemRule> ItemRules = new Dictionary<string, ItemRule>();

            [JsonProperty("CommonItemsPerContainer")]
            public int CommonItemsPerContainer = 1;

            [JsonProperty("RareItemsPerContainer")]
            public int RareItemsPerContainer = 1;

            [JsonProperty("CommonSpawnChance (0..1)")]
            public float CommonSpawnChance = 0.55f;

            [JsonProperty("RareSpawnChance (0..1)")]
            public float RareSpawnChance = 0.85f;

            [JsonProperty("RareInCommonContainerChance (0..1, chance per attempt)")]
            public float RareInCommonContainerChance = 0.02f;

            [JsonProperty("CommonInRareContainerChance (0..1, chance per attempt)")]
            public float CommonInRareContainerChance = 0.25f;

            [JsonProperty("MaxExtraSlots")]
            public int MaxExtraSlots = 2;

            [JsonProperty("CommonMaxStackAmount")]
            public int CommonMaxStackAmount = 10;

            [JsonProperty("RareMaxStackAmount")]
            public int RareMaxStackAmount = 2;

            [JsonProperty("SeasonalItemsEnabled")]
            public bool SeasonalItemsEnabled = false;

            [JsonProperty("LogUnknownItems")]
            public bool LogUnknownItems = false;

            [JsonProperty("RareContainerPrefabKeywords (part of prefab short name)")]
            public List<string> RareContainerKeywords = new List<string>
            {
                "crate_elite", "supply_drop", "hackable", "heli_crate", "bradley_crate", "crate_underwater_advanced"
            };

            [JsonProperty("IgnoredContainerPrefabKeywords (containers never touched)")]
            public List<string> IgnoredContainerKeywords = new List<string>();
        }

        private ConfigData cfg;
        private bool configBroken;

        protected override void LoadDefaultConfig()
        {
            cfg = new ConfigData();
            cfg.ConfigVersion = CurrentConfigVersion;
        }

        protected override void LoadConfig()
        {
            base.LoadConfig();
            try
            {
                cfg = Config.ReadObject<ConfigData>();
                if (cfg == null) throw new Exception("config is empty");
                Sanitize(cfg);
            }
            catch (Exception ex)
            {
                PrintError("Failed to read config: " + ex.Message + ". Defaults are used in memory; the file is NOT overwritten until you fix it or run expandedloot.rebuild confirm.");
                cfg = new ConfigData();
                cfg.ConfigVersion = CurrentConfigVersion;
                configBroken = true;
            }

            // Automatic migration: an older config (no ConfigVersion / ItemRules) is rewritten once with the new keys.
            // Lists and all settings are kept, only missing keys are added.
            if (!configBroken && cfg.ConfigVersion < CurrentConfigVersion)
            {
                int oldVersion = cfg.ConfigVersion;
                cfg.ConfigVersion = CurrentConfigVersion;
                try
                {
                    Config.WriteObject(cfg, true);
                    Puts(string.Format("Config migrated from version {0} to {1} (ItemRules section added, lists and settings kept).", oldVersion, CurrentConfigVersion));
                }
                catch (Exception ex)
                {
                    PrintError("Config migration could not be saved: " + ex.Message);
                }
            }
        }

        protected override void SaveConfig()
        {
            if (configBroken) return;
            Config.WriteObject(cfg, true);
        }

        private static void Sanitize(ConfigData c)
        {
            if (c.CommonItems == null) c.CommonItems = new List<string>();
            if (c.RareItems == null) c.RareItems = new List<string>();
            if (c.SeasonalCommonItems == null) c.SeasonalCommonItems = new List<string>();
            if (c.SeasonalRareItems == null) c.SeasonalRareItems = new List<string>();
            if (c.ExcludedItems == null) c.ExcludedItems = new List<string>();
            if (c.ItemRules == null) c.ItemRules = new Dictionary<string, ItemRule>();
            if (c.RareContainerKeywords == null) c.RareContainerKeywords = new List<string>();
            if (c.IgnoredContainerKeywords == null) c.IgnoredContainerKeywords = new List<string>();
        }

        #endregion

        #region Static data

        private const int HardCapacityLimit = 48;

        private static readonly HashSet<string> AllowedCategories = new HashSet<string>
        {
            "Weapon", "Ammunition", "Tool", "Medical", "Food", "Attire", "Resources", "Component", "Electrical", "Traps"
        };

        private static readonly HashSet<string> BlockedExact = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "attackhelicopter","ball","motorbike","motorbike_sidecar","bicycle","trike","kayak","ptboat","50cal.mounted",
            "50cal.mounted.left","50cal.mounted.right","rhib","rowboat","tugboat","skidoo","horse","minicopter",
            "minihelicopter.repair","mlrs","2module.car","3module.car","4module.car","2module.car.chassis",
            "3module.car.chassis","4module.car.chassis","scraptransportheli","sedan","ballista.mounted","ballista.static",
            "batteringram","batteringram.head.repair","catapult","siegetower","snowmobile","snowmobiletomaha","submarineduo",
            "submarinesolo","caboose","locomotive","wagon","workcart","hab","hab.armor","drone","parachute.deployed",
            "blueprintbase","spraycandecal","gloweyes","command.block","electric.generator.small","electric.simplelight",
            "clothing.mannequin","mannequin","ammo.snowballgun","ammo.rocket.smoke","note","photo","head.bag","toolgun",
            "water","water.salt","water.radioactive","minihelicopter.repair","storage_barrel_a","wall.frame.shopfront",
            "skull","wantedposter","wantedposter.wantedposter2","wantedposter.wantedposter3","wantedposter.wantedposter4"
        };

        private static readonly string[] BlockedPrefixes =
        {
            "vehicle.", "wallpaper.", "sign.", "horse.", "gates.", "wall.", "door.", "floor.", "legacy."
        };

        private static readonly HashSet<string> RareExact = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "rifle.ak","rifle.lr300","rifle.l96","rifle.bolt","rifle.m39","m16a2","lmg.m249","hmlmg","minigun",
            "rocket.launcher","multiplegrenadelauncher","homingmissile.launcher","shotgun.spas12","shotgun.m4","smg.mp5",
            "pistol.m92","pistol.python","revolver.hc","pistol.prototype17","military flamethrower","flamethrower",
            "explosive.timed","explosives","explosive.satchel","targeting.computer","keycard_red","fuse.highgrade",
            "metal.refined","advancedblueprintfragment","largemedkit","nightvisiongoggles","jackhammer","chainsaw",
            "metal.plate.torso","metal.facemask","tactical.gloves","supertea","weapon.mod.silencer","weapon.mod.8x.scope",
            "weapon.mod.holosight","weapon.mod.burstmodule","weapon.mod.gascompressionovedrive","weapon.mod.muzzleboost",
            "weapon.mod.targetingattachment","weapon.mod.small.scope","ammo.rocket.basic","ammo.rocket.hv","ammo.rocket.fire",
            "ammo.rocket.seeker","ammo.grenadelauncher.he","grenade.f1","bow.compound","minicrossbow","smg.thompson","smg.2",
            "rifle.sks","rifle.semiauto","pistol.semiauto","pistol.revolver","knife.combat","salvaged.cleaver","salvaged.sword",
            "axe.salvaged","icepick.salvaged","hammer.salvaged","workbench.upgrade.prototype","hq.metal.ore","techparts",
            "riflebody","semibody","smgbody","ballistic.helmet","ballistic.vest","ballistic.legarmor","scientistsuit_heavy",
            "samsite","autoturret","flameturret","electric.teslacoil"
        };

        private static readonly string[] RarePrefixes =
        {
            "heavy.plate", "hazmatsuit_scientist", "ballistic.", "rifle.ak.", "healingtea.pure", "maxhealthtea.pure",
            "oretea.pure", "woodtea.pure", "scraptea.pure", "pureharvestingtea", "purecoolingtea", "purewarmingtea",
            "radiationresisttea.pure", "radiationremovetea.pure", "purecraftingtea", "workbench.upgrade."
        };

        private static readonly HashSet<string> SeasonalExact = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "candycane","candycaneclub","coal","wrappedgift","wrappingpaper","snowball","snowballgun","snowman","snowmachine",
            "sled","sled.xmas","gingerbreadsuit","santabeard","santahat","giantcandycanedecor","giantlollipops","stocking.large",
            "stocking.small","attire.reindeer.headband","attire.snowman.helmet","chicken.costume","bunny.suit","horse.costume",
            "attire.bunnyears","attire.bunny.onesie","hat.bunnyhat","attire.nesthat","attire.egg.suit","easterbasket",
            "easterdoorwreath","pumpkinbasket","carvable.pumpkin","scarecrow","scarecrow.suit","scarecrowhead","draculacape",
            "draculamask","frankensteinmask","ghostsheet","halloween.mummysuit","mummymask","halloween.surgeonsuit","spiderweb",
            "spookyspeaker","skulldoorknocker","skull_fire_pit","cursedcauldron","gravestone","woodcross","coffin.storage",
            "jackolantern.angry","jackolantern.happy","vampire.stake","torch.torch.skull","hat.dragonmask","hat.horsemask",
            "hat.oxmask","hat.rabbitmask","hat.ratmask","hat.snakemask","hat.tigermask","silly.horse.mask","newyeargong",
            "chineselantern","chineselanternwhite","skylantern","dragondoorknocker","spear.cny","lunar.firecrackers",
            "movembermoustache","movembermoustachecard","confetticannon","cakefiveyear","hat.candle.birthday","pinata",
            "beachchair","beachparasol","beachtable","beachtowel","boogieboard","innertube","innertube.horse","innertube.unicorn",
            "paddlingpool","abovegroundpool","gun.water","pistol.water","sunglasses","sunglasses02black","sunglasses02camo",
            "sunglasses02red","sunglasses03black","sunglasses03chrome","sunglasses03gold","twitchsunglasses","twitch.headset",
            "hazmatsuit.kick","hazmatsuittwitch","hazmatsuit.lumberjack","lumberjack hoodie","kickgems","clatter.helmet",
            "hat.wellipets","pookie.bear","discord.trophy","discord.plushie","hazmat.plushy","heavy.scientist.plushie",
            "scientist.plushie","hazmatyoutooz","heavyscientistyoutooz","trophy","trophy2023","twitchrivalsflag",
            "twitchrivals2023desk","twitchrivals2025sofa","neonsigntr","arcade.machine.chippy","halloween.candy",
            "easter.bronzeegg","easter.goldegg","easter.paintedeggs","easter.silveregg","skullspikes","skullspikes.candles",
            "skullspikes.pumpkin","wall.graveyard.fence"
        };

        private static readonly string[] SeasonalPrefixes =
        {
            "xmas", "firework.", "rustige_egg", "halloween.", "frankenstein", "lunar", "charity.plushy", "easter",
            "horse.armor.lny", "wall.frame.lunar", "circleballoon", "heartballoon", "latexballoon", "latexclumpballoon",
            "mixedclumpballoon", "speechbubbleballoon", "starballoon", "skylantern.", "pie.pumpkin", "stocking."
        };

        #endregion

        #region State

        // An item that can be added to loot, with its list category and optional per-item rule.
        private class ItemEntry
        {
            public ItemDefinition Def;
            public bool Rare;          // came from RareItems / SeasonalRareItems
            public bool Ruled;         // has a per-item rule (own chance and/or container restriction)
            public float Chance;       // effective chance for ruled items: own chance, or the general chance of its category
            public string[] Containers = new string[0]; // lowercase; empty = default containers of its category
        }

        private bool ready;
        private HashSet<string> excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private Dictionary<string, ItemDefinition> defsByName = new Dictionary<string, ItemDefinition>(StringComparer.OrdinalIgnoreCase);
        private Dictionary<string, ItemRule> rulesByName = new Dictionary<string, ItemRule>(StringComparer.OrdinalIgnoreCase);
        private List<ItemEntry> generalCommon = new List<ItemEntry>(); // picked at random with the general chances
        private List<ItemEntry> generalRare = new List<ItemEntry>();
        private List<ItemEntry> ruledEntries = new List<ItemEntry>();  // rolled separately, one roll per item
        private readonly Dictionary<string, List<ItemEntry>> ruledCache = new Dictionary<string, List<ItemEntry>>();
        private readonly HashSet<int> pending = new HashSet<int>();
        private readonly HashSet<int> processedContainers = new HashSet<int>();

        #endregion

        #region Oxide hooks

        private void OnServerInitialized()
        {
            Initialize();
        }

        private void Unload()
        {
            ready = false;
            pending.Clear();
            processedContainers.Clear();
            ruledCache.Clear();
        }

        // The hook is called inside LootContainer.SpawnLoot before the vanilla fill.
        // We do not block it (return null) and process the container on the next tick, after vanilla loot exists.
        private void OnLootSpawn(LootContainer container)
        {
            if (!ready || container == null) return;
            if (container.inventory == null) return;

            int id = container.GetInstanceID();
            if (!pending.Add(id)) return;

            NextTick(() =>
            {
                pending.Remove(id);
                try
                {
                    ProcessContainer(container);
                }
                catch (Exception ex)
                {
                    PrintError("Error while processing container: " + ex);
                }
            });
        }

        #endregion

        #region Initialization

        private void Initialize()
        {
            defsByName.Clear();
            foreach (ItemDefinition def in ItemManager.itemList)
            {
                if (def == null || string.IsNullOrEmpty(def.shortname)) continue;
                defsByName[def.shortname] = def;
            }

            if (defsByName.Count == 0)
            {
                PrintError("Item definitions are not available. Plugin is disabled until reload.");
                return;
            }

            if (!cfg.Initialized && !configBroken)
            {
                BuildDefaultLists();
                cfg.Initialized = true;
                SaveConfig();
                Puts("First run: item lists were generated automatically. Review them in oxide/config/ExpandedLoot.json");
            }

            BuildCaches();
            ready = true;

            Puts(string.Format("Loaded: common={0}, rare={1}, ruled={2}, excluded={3}, seasonal={4}",
                generalCommon.Count, generalRare.Count, ruledEntries.Count, excluded.Count, cfg.SeasonalItemsEnabled ? "on" : "off"));
        }

        private Dictionary<string, ItemRule> BuildRules()
        {
            Dictionary<string, ItemRule> result = new Dictionary<string, ItemRule>(StringComparer.OrdinalIgnoreCase);
            foreach (KeyValuePair<string, ItemRule> kv in cfg.ItemRules)
            {
                if (string.IsNullOrWhiteSpace(kv.Key) || kv.Value == null) continue;

                float? chance = null;
                if (kv.Value.Chance.HasValue) chance = Mathf.Clamp01(kv.Value.Chance.Value);

                List<string> containers = new List<string>();
                if (kv.Value.Containers != null)
                {
                    foreach (string c in kv.Value.Containers)
                    {
                        if (string.IsNullOrWhiteSpace(c)) continue;
                        string norm = c.Trim().ToLowerInvariant();
                        if (!containers.Contains(norm)) containers.Add(norm);
                    }
                }

                if (!chance.HasValue && containers.Count == 0) continue; // empty rule = no rule

                ItemRule rule = new ItemRule();
                rule.Chance = chance;
                rule.Containers = containers;
                result[kv.Key.Trim()] = rule;
            }
            return result;
        }

        private void BuildCaches()
        {
            excluded = new HashSet<string>(
                cfg.ExcludedItems.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()),
                StringComparer.OrdinalIgnoreCase);

            rulesByName = BuildRules();

            List<ItemEntry> entries = new List<ItemEntry>();
            HashSet<string> seenRare = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> seenCommon = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // rare first: an item present in both lists is treated as rare
            CollectEntries(cfg.RareItems, true, entries, seenRare, null, "RareItems");
            if (cfg.SeasonalItemsEnabled)
                CollectEntries(cfg.SeasonalRareItems, true, entries, seenRare, null, "SeasonalRareItems");

            CollectEntries(cfg.CommonItems, false, entries, seenCommon, seenRare, "CommonItems");
            if (cfg.SeasonalItemsEnabled)
                CollectEntries(cfg.SeasonalCommonItems, false, entries, seenCommon, seenRare, "SeasonalCommonItems");

            List<ItemEntry> common = new List<ItemEntry>();
            List<ItemEntry> rare = new List<ItemEntry>();
            List<ItemEntry> ruled = new List<ItemEntry>();
            foreach (ItemEntry e in entries)
            {
                if (e.Ruled) ruled.Add(e);
                else if (e.Rare) rare.Add(e);
                else common.Add(e);
            }

            generalCommon = common;
            generalRare = rare;
            ruledEntries = ruled;
            ruledCache.Clear();
        }

        private void CollectEntries(List<string> source, bool rare, List<ItemEntry> target, HashSet<string> seen, HashSet<string> skipIfIn, string listName)
        {
            foreach (string raw in source)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                string name = raw.Trim();

                ItemDefinition def;
                if (!defsByName.TryGetValue(name, out def))
                {
                    if (cfg.LogUnknownItems)
                        PrintWarning(string.Format("Unknown shortName '{0}' in {1} (kept in config, ignored at runtime)", name, listName));
                    continue;
                }

                if (excluded.Contains(def.shortname)) continue;
                if (!cfg.SeasonalItemsEnabled && IsSeasonal(def.shortname)) continue;
                if (skipIfIn != null && skipIfIn.Contains(def.shortname)) continue;
                if (!seen.Add(def.shortname)) continue;

                ItemEntry entry = new ItemEntry();
                entry.Def = def;
                entry.Rare = rare;

                ItemRule rule;
                if (rulesByName.TryGetValue(def.shortname, out rule))
                {
                    entry.Containers = rule.Containers.ToArray();
                    entry.Ruled = true;
                    // own chance if set, otherwise the general chance of the item's category
                    entry.Chance = rule.Chance.HasValue ? rule.Chance.Value : (rare ? cfg.RareSpawnChance : cfg.CommonSpawnChance);
                }

                target.Add(entry);
            }
        }

        #endregion

        #region Classification

        private static bool IsSeasonal(string shortname)
        {
            if (SeasonalExact.Contains(shortname)) return true;
            string s = shortname.ToLowerInvariant();
            foreach (string p in SeasonalPrefixes)
                if (s.StartsWith(p, StringComparison.Ordinal)) return true;
            return false;
        }

        private static bool IsNeverAutoLoot(ItemDefinition def)
        {
            if (!AllowedCategories.Contains(def.category.ToString())) return true;
            if (BlockedExact.Contains(def.shortname)) return true;
            string s = def.shortname.ToLowerInvariant();
            foreach (string p in BlockedPrefixes)
                if (s.StartsWith(p, StringComparison.Ordinal)) return true;
            if (s.StartsWith("#", StringComparison.Ordinal)) return true;
            return false;
        }

        private static bool IsRareDefinition(ItemDefinition def)
        {
            if (RareExact.Contains(def.shortname)) return true;
            string s = def.shortname.ToLowerInvariant();
            foreach (string p in RarePrefixes)
                if (s.StartsWith(p, StringComparison.Ordinal)) return true;

            string rarity = def.rarity.ToString();
            return rarity == "Rare" || rarity == "VeryRare";
        }

        private void BuildDefaultLists()
        {
            List<string> common = new List<string>();
            List<string> rare = new List<string>();
            List<string> seasonalCommon = new List<string>();
            List<string> seasonalRare = new List<string>();

            foreach (ItemDefinition def in ItemManager.itemList.OrderBy(d => d.shortname, StringComparer.OrdinalIgnoreCase))
            {
                if (def == null || string.IsNullOrEmpty(def.shortname)) continue;
                if (IsNeverAutoLoot(def)) continue;

                bool isRare = IsRareDefinition(def);
                bool seasonal = IsSeasonal(def.shortname);

                if (seasonal)
                {
                    if (isRare) seasonalRare.Add(def.shortname);
                    else seasonalCommon.Add(def.shortname);
                }
                else
                {
                    if (isRare) rare.Add(def.shortname);
                    else common.Add(def.shortname);
                }
            }

            cfg.CommonItems = common;
            cfg.RareItems = rare;
            cfg.SeasonalCommonItems = seasonalCommon;
            cfg.SeasonalRareItems = seasonalRare;
        }

        private bool IsRareContainer(LootContainer container)
        {
            if (container is SupplyDrop) return true;
            if (container is HackableLockedCrate) return true;

            string name = (container.ShortPrefabName ?? string.Empty).ToLowerInvariant();
            foreach (string kw in cfg.RareContainerKeywords)
            {
                if (string.IsNullOrWhiteSpace(kw)) continue;
                if (name.Contains(kw.Trim().ToLowerInvariant())) return true;
            }
            return false;
        }

        private bool IsIgnoredContainer(LootContainer container)
        {
            if (cfg.IgnoredContainerKeywords.Count == 0) return false;
            string name = (container.ShortPrefabName ?? string.Empty).ToLowerInvariant();
            foreach (string kw in cfg.IgnoredContainerKeywords)
            {
                if (string.IsNullOrWhiteSpace(kw)) continue;
                if (name.Contains(kw.Trim().ToLowerInvariant())) return true;
            }
            return false;
        }

        // Container keyword syntax: "@rare" / "@common" = container category, "=name" = exact prefab short name, otherwise part of the prefab short name.
        private static bool KeywordMatches(string keyword, string prefab, bool rareContainer)
        {
            if (keyword == "@rare") return rareContainer;
            if (keyword == "@common") return !rareContainer;
            if (keyword.Length > 1 && keyword[0] == '=') return prefab == keyword.Substring(1);
            return prefab.Contains(keyword);
        }

        // Ruled items that may drop from a container with this prefab name. Cached per prefab name, so the item list is not scanned for every container.
        private List<ItemEntry> GetRuledFor(string prefab, bool rareContainer)
        {
            string key = prefab + (rareContainer ? "|r" : "|c");
            List<ItemEntry> list;
            if (ruledCache.TryGetValue(key, out list)) return list;

            list = new List<ItemEntry>();
            foreach (ItemEntry e in ruledEntries)
            {
                bool match;
                if (e.Containers.Length == 0)
                {
                    match = e.Rare == rareContainer; // default containers of the item's category
                }
                else
                {
                    match = false;
                    foreach (string kw in e.Containers)
                    {
                        if (KeywordMatches(kw, prefab, rareContainer)) { match = true; break; }
                    }
                }
                if (match) list.Add(e);
            }

            ruledCache[key] = list;
            return list;
        }

        #endregion

        #region Loot processing

        private struct PlannedItem
        {
            public ItemDefinition Def;
            public bool Rare;
        }

        private void ProcessContainer(LootContainer container)
        {
            if (!ready) return;
            if (container == null || container.IsDestroyed) return;
            ItemContainer inv = container.inventory;
            if (inv == null || inv.itemList == null) return;
            if (IsIgnoredContainer(container)) return;

            if (processedContainers.Count > 50000) processedContainers.Clear();
            processedContainers.Add(container.GetInstanceID());

            // 1. Remove excluded items (vanilla ones included). Only this world loot container is touched.
            bool changed = false;
            if (excluded.Count > 0)
            {
                for (int i = inv.itemList.Count - 1; i >= 0; i--)
                {
                    Item item = inv.itemList[i];
                    if (item == null || item.info == null) continue;
                    if (!excluded.Contains(item.info.shortname)) continue;
                    item.RemoveFromContainer();
                    item.Remove();
                    changed = true;
                }
            }

            // 2. Plan additional items
            bool rareContainer = IsRareContainer(container);
            string prefab = (container.ShortPrefabName ?? string.Empty).ToLowerInvariant();
            List<PlannedItem> plan = new List<PlannedItem>();
            HashSet<string> chosen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            int free = Math.Max(0, inv.capacity - inv.itemList.Count);
            int extraAllowed = Math.Max(0, Math.Min(cfg.MaxExtraSlots, HardCapacityLimit - inv.capacity));
            int budget = free + extraAllowed;

            if (budget > 0)
            {
                // 2a. items with their own rule: one independent roll per item, only in the containers the rule allows
                PlanRuled(plan, chosen, budget, GetRuledFor(prefab, rareContainer));

                // 2b. general random additions
                if (rareContainer)
                {
                    PlanAttempts(plan, chosen, budget, generalRare, true, cfg.RareItemsPerContainer, cfg.RareSpawnChance);
                    PlanAttempts(plan, chosen, budget, generalCommon, false, cfg.CommonItemsPerContainer, cfg.CommonInRareContainerChance);
                }
                else
                {
                    PlanAttempts(plan, chosen, budget, generalCommon, false, cfg.CommonItemsPerContainer, cfg.CommonSpawnChance);
                    PlanAttempts(plan, chosen, budget, generalRare, true, cfg.RareItemsPerContainer, cfg.RareInCommonContainerChance);
                }
            }

            // 3. Create and place
            if (plan.Count > 0)
            {
                int needExtra = plan.Count - free;
                if (needExtra > 0)
                    inv.capacity += Math.Min(needExtra, extraAllowed);

                foreach (PlannedItem p in plan)
                {
                    Item item = ItemManager.Create(p.Def, PickAmount(p.Def, p.Rare), 0UL);
                    if (item == null)
                    {
                        if (cfg.LogUnknownItems) PrintWarning("Could not create item " + p.Def.shortname);
                        continue;
                    }

                    if (!item.MoveToContainer(inv))
                    {
                        if (cfg.LogUnknownItems) PrintWarning("No room for " + p.Def.shortname + " in " + container.ShortPrefabName);
                        item.Remove();
                        continue;
                    }
                    changed = true;
                }
            }

            if (changed) inv.MarkDirty();
        }

        private void PlanRuled(List<PlannedItem> plan, HashSet<string> chosen, int budget, List<ItemEntry> candidates)
        {
            int count = candidates.Count;
            if (count == 0) return;

            // start from a random item so that, when slots run out, the same items are not always the ones left out
            int start = UnityEngine.Random.Range(0, count);
            for (int k = 0; k < count; k++)
            {
                if (plan.Count >= budget) return;
                ItemEntry e = candidates[(start + k) % count];
                if (e.Chance <= 0f) continue;
                if (UnityEngine.Random.value >= e.Chance) continue;
                if (excluded.Contains(e.Def.shortname)) continue;
                if (!chosen.Add(e.Def.shortname)) continue;

                plan.Add(new PlannedItem { Def = e.Def, Rare = e.Rare });
            }
        }

        private void PlanAttempts(List<PlannedItem> plan, HashSet<string> chosen, int budget, List<ItemEntry> pool, bool rare, int attempts, float chance)
        {
            if (pool.Count == 0 || attempts <= 0 || chance <= 0f) return;

            for (int i = 0; i < attempts; i++)
            {
                if (plan.Count >= budget) return;
                if (UnityEngine.Random.value > chance) continue;

                // up to a few retries to avoid picking the same item twice in one container
                for (int tries = 0; tries < 4; tries++)
                {
                    ItemEntry entry = pool[UnityEngine.Random.Range(0, pool.Count)];
                    if (entry == null || entry.Def == null) continue;
                    if (excluded.Contains(entry.Def.shortname)) continue;
                    if (!chosen.Add(entry.Def.shortname)) continue;

                    plan.Add(new PlannedItem { Def = entry.Def, Rare = rare });
                    break;
                }
            }
        }

        private int PickAmount(ItemDefinition def, bool rare)
        {
            int max = def.stackable;
            if (max <= 1) return 1;
            int cap = rare ? cfg.RareMaxStackAmount : cfg.CommonMaxStackAmount;
            cap = Mathf.Clamp(cap, 1, max);
            return UnityEngine.Random.Range(1, cap + 1);
        }

        #endregion

        #region Console commands

        private Dictionary<string, int> CountContainers(Dictionary<string, bool> rareFlags)
        {
            Dictionary<string, int> counts = new Dictionary<string, int>();
            foreach (BaseNetworkable entity in BaseNetworkable.serverEntities)
            {
                LootContainer lc = entity as LootContainer;
                if (lc == null || lc.IsDestroyed) continue;
                string name = (lc.ShortPrefabName ?? string.Empty).ToLowerInvariant();
                int c;
                counts.TryGetValue(name, out c);
                counts[name] = c + 1;
                if (rareFlags != null && !rareFlags.ContainsKey(name))
                    rareFlags[name] = IsRareContainer(lc);
            }
            return counts;
        }

        // Prints the prefab names of all loot containers on the map, so that exact names can be used in ItemRules.
        [ConsoleCommand("expandedloot.containers")]
        private void CmdContainers(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;

            Dictionary<string, bool> rareFlags = new Dictionary<string, bool>();
            Dictionary<string, int> counts = CountContainers(rareFlags);

            StringBuilder sb = new StringBuilder();
            sb.AppendLine("[ExpandedLoot] Loot containers on the map (prefab short name, count, category):");
            foreach (KeyValuePair<string, int> kv in counts.OrderBy(k => k.Key, StringComparer.Ordinal))
                sb.AppendLine(string.Format("  {0}  x{1}  [{2}]", kv.Key, kv.Value, rareFlags[kv.Key] ? "rare" : "common"));
            sb.AppendLine(string.Format("  Total kinds: {0}. Use these names (or a part of a name) in ItemRules -> Containers.", counts.Count));
            arg.ReplyWith(sb.ToString());
        }

        [ConsoleCommand("expandedloot.check")]
        private void CmdCheck(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;

            StringBuilder sb = new StringBuilder();
            sb.AppendLine("[ExpandedLoot] Check:");

            CheckList(sb, "CommonItems", cfg.CommonItems);
            CheckList(sb, "RareItems", cfg.RareItems);
            CheckList(sb, "SeasonalCommonItems", cfg.SeasonalCommonItems);
            CheckList(sb, "SeasonalRareItems", cfg.SeasonalRareItems);
            CheckList(sb, "ExcludedItems", cfg.ExcludedItems);

            HashSet<string> exc = new HashSet<string>(cfg.ExcludedItems.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()), StringComparer.OrdinalIgnoreCase);

            Dictionary<string, List<string>> allowedLists = new Dictionary<string, List<string>>();
            allowedLists["CommonItems"] = cfg.CommonItems;
            allowedLists["RareItems"] = cfg.RareItems;
            allowedLists["SeasonalCommonItems"] = cfg.SeasonalCommonItems;
            allowedLists["SeasonalRareItems"] = cfg.SeasonalRareItems;

            // duplicates between allowed lists
            Dictionary<string, string> owner = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            int dupes = 0;
            foreach (KeyValuePair<string, List<string>> kv in allowedLists)
            {
                foreach (string raw in kv.Value)
                {
                    if (string.IsNullOrWhiteSpace(raw)) continue;
                    string n = raw.Trim();
                    string prev;
                    if (owner.TryGetValue(n, out prev))
                    {
                        if (prev != kv.Key)
                        {
                            sb.AppendLine(string.Format("  DUPLICATE: '{0}' is in {1} and {2}", n, prev, kv.Key));
                            dupes++;
                        }
                    }
                    else owner[n] = kv.Key;
                }
            }
            if (dupes == 0) sb.AppendLine("  No duplicates between allowed lists.");

            // allowed and excluded at once
            int conflicts = 0;
            foreach (KeyValuePair<string, string> kv in owner)
            {
                if (exc.Contains(kv.Key))
                {
                    sb.AppendLine(string.Format("  CONFLICT: '{0}' is in {1} AND in ExcludedItems (exclusion wins)", kv.Key, kv.Value));
                    conflicts++;
                }
            }
            if (conflicts == 0) sb.AppendLine("  No allowed/excluded conflicts.");

            // entries that cannot be created
            int notCreatable = 0;
            foreach (KeyValuePair<string, string> kv in owner)
            {
                ItemDefinition def;
                if (!defsByName.TryGetValue(kv.Key, out def)) continue;
                Item test = null;
                try
                {
                    test = ItemManager.Create(def, 1, 0UL);
                }
                catch (Exception ex)
                {
                    sb.AppendLine(string.Format("  CANNOT CREATE: '{0}' ({1})", kv.Key, ex.Message));
                    notCreatable++;
                    continue;
                }

                if (test == null)
                {
                    sb.AppendLine(string.Format("  CANNOT CREATE: '{0}'", kv.Key));
                    notCreatable++;
                }
                else test.Remove();
            }
            if (notCreatable == 0) sb.AppendLine("  All listed items can be created.");

            CheckRules(sb, owner, exc);

            sb.AppendLine(string.Format("  Active candidates: common={0}, rare={1}, ruled={2}, excluded={3}, seasonal={4}",
                generalCommon.Count, generalRare.Count, ruledEntries.Count, excluded.Count, cfg.SeasonalItemsEnabled ? "on" : "off"));
            arg.ReplyWith(sb.ToString());
        }

        private void CheckRules(StringBuilder sb, Dictionary<string, string> owner, HashSet<string> exc)
        {
            sb.AppendLine(string.Format("  ItemRules: {0} entries", cfg.ItemRules.Count));
            if (cfg.ItemRules.Count == 0) return;

            Dictionary<string, int> counts = null;
            int problems = 0;

            foreach (KeyValuePair<string, ItemRule> kv in cfg.ItemRules)
            {
                string name = (kv.Key ?? string.Empty).Trim();
                ItemRule rule = kv.Value;

                if (rule == null)
                {
                    sb.AppendLine(string.Format("    RULE EMPTY: '{0}' is null", name));
                    problems++;
                    continue;
                }

                bool hasContainers = rule.Containers != null && rule.Containers.Any(c => !string.IsNullOrWhiteSpace(c));
                if (!rule.Chance.HasValue && !hasContainers)
                {
                    sb.AppendLine(string.Format("    RULE EMPTY: '{0}' has neither Chance nor Containers (ignored)", name));
                    problems++;
                }

                if (!defsByName.ContainsKey(name))
                {
                    sb.AppendLine(string.Format("    RULE UNKNOWN ITEM: '{0}' does not exist in this Rust version", name));
                    problems++;
                    continue;
                }

                if (exc.Contains(name))
                {
                    sb.AppendLine(string.Format("    RULE IGNORED: '{0}' is in ExcludedItems", name));
                    problems++;
                }
                else if (!owner.ContainsKey(name))
                {
                    sb.AppendLine(string.Format("    RULE IGNORED: '{0}' is not in any item list (rules only work for listed items)", name));
                    problems++;
                }
                else if (!cfg.SeasonalItemsEnabled && IsSeasonal(name))
                {
                    sb.AppendLine(string.Format("    RULE IGNORED: '{0}' is seasonal and SeasonalItemsEnabled is false", name));
                    problems++;
                }

                if (rule.Chance.HasValue && (rule.Chance.Value < 0f || rule.Chance.Value > 1f))
                {
                    sb.AppendLine(string.Format("    CHANCE OUT OF RANGE: '{0}' = {1} (will be clamped to 0..1)", name, rule.Chance.Value));
                    problems++;
                }

                if (hasContainers)
                {
                    if (counts == null) counts = CountContainers(null);
                    foreach (string raw in rule.Containers)
                    {
                        if (string.IsNullOrWhiteSpace(raw)) continue;
                        string kw = raw.Trim().ToLowerInvariant();
                        if (kw == "@rare" || kw == "@common") continue;

                        bool found = false;
                        foreach (string prefab in counts.Keys)
                        {
                            if (KeywordMatches(kw, prefab, false)) { found = true; break; }
                        }
                        if (!found)
                        {
                            sb.AppendLine(string.Format("    NO MATCHING CONTAINER NOW: '{0}' for item '{1}' (fine for airdrops and hackable crates; otherwise check the name with expandedloot.containers)", kw, name));
                            problems++;
                        }
                    }
                }
            }

            if (problems == 0) sb.AppendLine("    All rules look fine.");
        }

        private void CheckList(StringBuilder sb, string listName, List<string> list)
        {
            int total = 0;
            List<string> unknown = new List<string>();
            foreach (string raw in list)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                total++;
                if (!defsByName.ContainsKey(raw.Trim())) unknown.Add(raw.Trim());
            }
            sb.AppendLine(string.Format("  {0}: {1} entries, unknown: {2}", listName, total, unknown.Count));
            foreach (string u in unknown)
                sb.AppendLine("    unknown shortName: " + u);
        }

        [ConsoleCommand("expandedloot.rebuild")]
        private void CmdRebuild(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;

            bool confirmed = arg.HasArgs(1) && string.Equals(arg.GetString(0, string.Empty), "confirm", StringComparison.OrdinalIgnoreCase);
            if (!confirmed)
            {
                arg.ReplyWith("[ExpandedLoot] WARNING: this will REGENERATE CommonItems, RareItems, SeasonalCommonItems and SeasonalRareItems and overwrite your manual edits of those lists. " +
                              "ExcludedItems, ItemRules and all chance/amount settings are NOT changed. Unknown custom entries are kept. A backup is saved to oxide/data/ExpandedLoot_backup.json. " +
                              "To proceed run: expandedloot.rebuild confirm");
                return;
            }

            if (defsByName.Count == 0)
            {
                arg.ReplyWith("[ExpandedLoot] Item definitions are not available, rebuild cancelled.");
                return;
            }

            try
            {
                Interface.Oxide.DataFileSystem.WriteObject("ExpandedLoot_backup", cfg);
            }
            catch (Exception ex)
            {
                arg.ReplyWith("[ExpandedLoot] Could not write backup, rebuild cancelled: " + ex.Message);
                return;
            }

            // remember custom unknown entries
            List<string> keepCommon = cfg.CommonItems.Where(s => !string.IsNullOrWhiteSpace(s) && !defsByName.ContainsKey(s.Trim())).ToList();
            List<string> keepRare = cfg.RareItems.Where(s => !string.IsNullOrWhiteSpace(s) && !defsByName.ContainsKey(s.Trim())).ToList();
            List<string> keepSC = cfg.SeasonalCommonItems.Where(s => !string.IsNullOrWhiteSpace(s) && !defsByName.ContainsKey(s.Trim())).ToList();
            List<string> keepSR = cfg.SeasonalRareItems.Where(s => !string.IsNullOrWhiteSpace(s) && !defsByName.ContainsKey(s.Trim())).ToList();

            configBroken = false; // an explicit rebuild is allowed to write a valid config
            BuildDefaultLists();
            cfg.CommonItems.AddRange(keepCommon);
            cfg.RareItems.AddRange(keepRare);
            cfg.SeasonalCommonItems.AddRange(keepSC);
            cfg.SeasonalRareItems.AddRange(keepSR);
            cfg.Initialized = true;
            cfg.ConfigVersion = CurrentConfigVersion;
            SaveConfig();
            BuildCaches();
            ready = true;

            int keptTotal = keepCommon.Count + keepRare.Count + keepSC.Count + keepSR.Count;
            arg.ReplyWith(string.Format("[ExpandedLoot] Rebuilt. common={0}, rare={1}, seasonalCommon={2}, seasonalRare={3}. Unknown custom entries kept: {4}. Backup: oxide/data/ExpandedLoot_backup.json",
                cfg.CommonItems.Count, cfg.RareItems.Count, cfg.SeasonalCommonItems.Count, cfg.SeasonalRareItems.Count, keptTotal));
        }

        // Loot containers spawned BEFORE the plugin loaded were not processed by the hook.
        // This command processes them once (containers already processed in this session are skipped).
        [ConsoleCommand("expandedloot.apply")]
        private void CmdApply(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;

            bool confirmed = arg.HasArgs(1) && string.Equals(arg.GetString(0, string.Empty), "confirm", StringComparison.OrdinalIgnoreCase);
            if (!confirmed)
            {
                arg.ReplyWith("[ExpandedLoot] This will apply exclusions and add extra loot to ALL existing world loot containers not yet processed in this session. " +
                              "Run once after plugin load: expandedloot.apply confirm");
                return;
            }

            if (!ready)
            {
                arg.ReplyWith("[ExpandedLoot] Plugin is not ready.");
                return;
            }

            int processed = 0;
            List<LootContainer> targets = new List<LootContainer>();
            foreach (BaseNetworkable entity in BaseNetworkable.serverEntities)
            {
                LootContainer lc = entity as LootContainer;
                if (lc == null || lc.IsDestroyed || lc.inventory == null) continue;
                if (processedContainers.Contains(lc.GetInstanceID())) continue;
                targets.Add(lc);
            }

            foreach (LootContainer lc in targets)
            {
                try
                {
                    ProcessContainer(lc);
                    processed++;
                }
                catch (Exception ex)
                {
                    PrintError("Error while applying to container: " + ex);
                }
            }

            arg.ReplyWith(string.Format("[ExpandedLoot] Processed existing containers: {0}", processed));
        }

        #endregion
    }
}
