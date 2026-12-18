using System;
using System.Collections.Generic;
using Newtonsoft.Json;
using Oxide.Core;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("ItemNameFix", "Jack Nova", "1.0.0")]
    [Description("Removes English custom names from items, so they show the localized (Russian) name and stack with normal items.")]
    class ItemNameFix : RustPlugin
    {
        #region Config

        private class ConfigData
        {
            [JsonProperty("LogChanges (print every cleared name with the place it was found in)")]
            public bool LogChanges = false;

            [JsonProperty("ScanOnServerStart (fix items that already exist in boxes, corpses and inventories)")]
            public bool ScanOnServerStart = true;

            [JsonProperty("ScanDelaySeconds (delay before the scan on server start)")]
            public float ScanDelaySeconds = 20f;

            [JsonProperty("ClearAllCustomNames (also clears names that are not the English item name; use only if the default is not enough)")]
            public bool ClearAllCustomNames = false;

            [JsonProperty("ExtraNamesToClear (additional names, case insensitive)")]
            public List<string> ExtraNamesToClear = new List<string>();
        }

        private ConfigData cfg;

        protected override void LoadDefaultConfig()
        {
            cfg = new ConfigData();
        }

        protected override void LoadConfig()
        {
            base.LoadConfig();
            try
            {
                cfg = Config.ReadObject<ConfigData>();
                if (cfg == null) throw new Exception("config is empty");
                if (cfg.ExtraNamesToClear == null) cfg.ExtraNamesToClear = new List<string>();
            }
            catch (Exception ex)
            {
                PrintError("Failed to read config: " + ex.Message + ". Defaults are used in memory; the file is not overwritten.");
                cfg = new ConfigData();
            }
        }

        protected override void SaveConfig()
        {
            Config.WriteObject(cfg, true);
        }

        #endregion

        #region State

        private HashSet<string> extraNames = new HashSet<string>();
        private readonly Dictionary<int, string> englishNames = new Dictionary<int, string>();
        private readonly Dictionary<ItemContainer, List<Item>> pendingRestack = new Dictionary<ItemContainer, List<Item>>();
        private bool restackScheduled;
        private int clearedTotal;

        #endregion

        #region Oxide hooks

        private void OnServerInitialized()
        {
            extraNames = new HashSet<string>();
            foreach (string s in cfg.ExtraNamesToClear)
            {
                if (!string.IsNullOrWhiteSpace(s)) extraNames.Add(s.Trim().ToLowerInvariant());
            }

            if (cfg.ScanOnServerStart)
                timer.Once(Mathf.Max(1f, cfg.ScanDelaySeconds), RunScanWithLog);
        }

        private void Unload()
        {
            pendingRestack.Clear();
            englishNames.Clear();
        }

        // Called for every item that lands in any container: loot, recycler output, crafting, player inventory.
        // The fast path (item without a custom name) is a single string check.
        private void OnItemAddedToContainer(ItemContainer container, Item item)
        {
            if (container == null || item == null || item.info == null) return;
            if (string.IsNullOrEmpty(item.name)) return;
            if (!ShouldClear(item)) return;

            ClearName(item, container);

            if (item.info.stackable > 1)
                QueueRestack(container, item);
        }

        // Safety net: fix a container when somebody opens it.
        private void OnLootEntity(BasePlayer player, BaseEntity entity)
        {
            if (entity == null) return;
            NextTick(() =>
            {
                try
                {
                    FixEntity(entity);
                }
                catch (Exception ex)
                {
                    PrintError("Error while fixing a looted container: " + ex);
                }
            });
        }

        private void OnPlayerConnected(BasePlayer player)
        {
            if (player == null) return;
            NextTick(() =>
            {
                try
                {
                    if (player != null && player.IsConnected) FixPlayer(player);
                }
                catch (Exception ex)
                {
                    PrintError("Error while fixing a player inventory: " + ex);
                }
            });
        }

        #endregion

        #region Name logic

        private string EnglishName(ItemDefinition def)
        {
            string cached;
            if (englishNames.TryGetValue(def.itemid, out cached)) return cached;

            string eng = string.Empty;
            if (def.displayName != null && !string.IsNullOrEmpty(def.displayName.english))
                eng = def.displayName.english.Trim().ToLowerInvariant();

            englishNames[def.itemid] = eng;
            return eng;
        }

        private bool ShouldClear(Item item)
        {
            if (cfg.ClearAllCustomNames) return true;

            string name = item.name.Trim().ToLowerInvariant();
            if (name.Length == 0) return true;
            if (name == EnglishName(item.info)) return true;
            if (name == item.info.shortname.ToLowerInvariant()) return true;
            return extraNames.Contains(name);
        }

        private static string Where(ItemContainer container)
        {
            if (container == null) return "unknown";
            if (container.playerOwner != null) return "player " + container.playerOwner.displayName;
            if (container.entityOwner != null) return container.entityOwner.ShortPrefabName;
            return "container";
        }

        private void ClearName(Item item, ItemContainer container)
        {
            if (cfg.LogChanges)
                Puts(string.Format("Cleared name '{0}' of {1} x{2} in {3}", item.name, item.info.shortname, item.amount, Where(container)));

            item.name = null;
            item.MarkDirty();
            clearedTotal++;
        }

        #endregion

        #region Stacking

        private void QueueRestack(ItemContainer container, Item item)
        {
            List<Item> list;
            if (!pendingRestack.TryGetValue(container, out list))
            {
                list = new List<Item>();
                pendingRestack[container] = list;
            }
            list.Add(item);

            if (restackScheduled) return;
            restackScheduled = true;
            NextTick(ProcessRestackQueue);
        }

        private void ProcessRestackQueue()
        {
            restackScheduled = false;
            if (pendingRestack.Count == 0) return;

            List<KeyValuePair<ItemContainer, List<Item>>> work = new List<KeyValuePair<ItemContainer, List<Item>>>(pendingRestack);
            pendingRestack.Clear();

            foreach (KeyValuePair<ItemContainer, List<Item>> kv in work)
            {
                foreach (Item item in kv.Value)
                {
                    try
                    {
                        TryRestack(kv.Key, item);
                    }
                    catch (Exception ex)
                    {
                        PrintError("Error while restacking an item: " + ex);
                    }
                }
            }
        }

        // Merges the item into another stack of the same item in the same container, if there is room in one.
        private void TryRestack(ItemContainer container, Item item)
        {
            if (container == null || item == null || item.info == null) return;
            if (item.parent != container) return;
            if (item.info.stackable <= 1) return;
            if (container.itemList == null) return;

            bool hasTarget = false;
            for (int i = 0; i < container.itemList.Count; i++)
            {
                Item other = container.itemList[i];
                if (other == null || other == item || other.info == null) continue;
                if (other.info.itemid != item.info.itemid) continue;
                if (other.amount >= other.info.stackable) continue;
                if (!string.IsNullOrEmpty(other.name)) continue;
                hasTarget = true;
                break;
            }
            if (!hasTarget) return;

            int position = item.position;
            item.RemoveFromContainer();

            // the game's own stacking logic decides what can be merged
            if (item.MoveToContainer(container)) return;

            // nothing left to merge or no free slot: put the (possibly reduced) item back where it was
            if (item.MoveToContainer(container, position, false)) return;
            if (item.MoveToContainer(container, -1, false)) return;

            // last resort: never lose the item
            BaseEntity owner = container.entityOwner;
            if (owner == null && container.playerOwner != null) owner = container.playerOwner;
            Vector3 dropPos = owner != null ? owner.transform.position + Vector3.up : Vector3.zero;
            item.Drop(dropPos, Vector3.up);
        }

        #endregion

        #region Fixing containers

        private int FixContainer(ItemContainer container)
        {
            if (container == null || container.itemList == null || container.itemList.Count == 0) return 0;

            List<Item> fixedItems = null;
            for (int i = 0; i < container.itemList.Count; i++)
            {
                Item item = container.itemList[i];
                if (item == null || item.info == null || string.IsNullOrEmpty(item.name)) continue;
                if (!ShouldClear(item)) continue;

                ClearName(item, container);
                if (fixedItems == null) fixedItems = new List<Item>();
                fixedItems.Add(item);
            }

            if (fixedItems == null) return 0;

            foreach (Item item in fixedItems)
            {
                if (item.info != null && item.parent == container)
                    TryRestack(container, item);
            }
            return fixedItems.Count;
        }

        private int FixPlayer(BasePlayer player)
        {
            if (player == null || player.inventory == null) return 0;
            int count = 0;
            count += FixContainer(player.inventory.containerMain);
            count += FixContainer(player.inventory.containerBelt);
            count += FixContainer(player.inventory.containerWear);
            return count;
        }

        private int FixEntity(BaseNetworkable entity)
        {
            StorageContainer storage = entity as StorageContainer;
            if (storage != null) return FixContainer(storage.inventory);

            LootableCorpse corpse = entity as LootableCorpse;
            if (corpse != null)
            {
                int count = 0;
                if (corpse.containers != null)
                {
                    foreach (ItemContainer c in corpse.containers) count += FixContainer(c);
                }
                return count;
            }

            DroppedItemContainer dropped = entity as DroppedItemContainer;
            if (dropped != null) return FixContainer(dropped.inventory);

            BasePlayer player = entity as BasePlayer;
            if (player != null) return FixPlayer(player);

            return 0;
        }

        private int ScanAll()
        {
            List<BaseNetworkable> entities = new List<BaseNetworkable>();
            foreach (BaseNetworkable entity in BaseNetworkable.serverEntities)
            {
                if (entity is StorageContainer || entity is LootableCorpse || entity is DroppedItemContainer || entity is BasePlayer)
                    entities.Add(entity);
            }

            int total = 0;
            foreach (BaseNetworkable entity in entities)
            {
                if (entity == null || entity.IsDestroyed) continue;
                try
                {
                    total += FixEntity(entity);
                }
                catch (Exception ex)
                {
                    PrintError("Error while scanning an entity: " + ex);
                }
            }
            return total;
        }

        private void RunScanWithLog()
        {
            int fixedCount = ScanAll();
            Puts(string.Format("Scan finished: names cleared on {0} items.", fixedCount));
        }

        #endregion

        #region Commands

        [ConsoleCommand("itemnamefix.scan")]
        private void CmdScan(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;
            int fixedCount = ScanAll();
            arg.ReplyWith(string.Format("[ItemNameFix] Scan finished: names cleared on {0} items. Total since plugin load: {1}.", fixedCount, clearedTotal));
        }

        [ConsoleCommand("itemnamefix.stats")]
        private void CmdStats(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;
            arg.ReplyWith(string.Format("[ItemNameFix] Names cleared since plugin load: {0}. LogChanges: {1}, ClearAllCustomNames: {2}.", clearedTotal, cfg.LogChanges, cfg.ClearAllCustomNames));
        }

        #endregion
    }
}
