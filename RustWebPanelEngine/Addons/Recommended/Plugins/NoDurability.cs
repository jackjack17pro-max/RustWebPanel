
using System;
using System.Collections.Generic;
using Newtonsoft.Json;
using Oxide.Core;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("NoDurability", "Jack Nova", "1.2.0")]
    [Description("Protects individual items from durability loss and supports custom names.")]
    public class NoDurability : RustPlugin
    {
        private const string ProtectedSuffix = "[ND]";

        private PluginData data;

        private class PluginData
        {
            [JsonProperty("protectedItems")]
            public HashSet<string> ProtectedItems = new HashSet<string>();

            [JsonProperty("customNames")]
            public Dictionary<string, string> CustomNames = new Dictionary<string, string>();
        }

        private void Init()
        {
            LoadData();
            cmd.AddChatCommand("nd", this, nameof(CmdNoDurability));
        }

        private void OnServerInitialized()
        {
            SaveData();
        }

        private void OnServerSave()
        {
            SaveData();
        }

        private void Unload()
        {
            SaveData();
        }

        private void LoadData()
        {
            try
            {
                data = Interface.Oxide.DataFileSystem.ReadObject<PluginData>(Name);
            }
            catch
            {
                data = new PluginData();
            }

            if (data == null)
                data = new PluginData();

            if (data.ProtectedItems == null)
                data.ProtectedItems = new HashSet<string>();

            if (data.CustomNames == null)
                data.CustomNames = new Dictionary<string, string>();
        }

        private void SaveData()
        {
            if (data != null)
                Interface.Oxide.DataFileSystem.WriteObject(Name, data);
        }

        private string GetItemKey(Item item)
        {
            return item == null ? null : item.uid.ToString();
        }

        private bool IsIndividuallyProtected(Item item)
        {
            string key = GetItemKey(item);
            return !string.IsNullOrEmpty(key) && data.ProtectedItems.Contains(key);
        }

        private string GetCustomName(Item item)
        {
            string key = GetItemKey(item);
            string name;

            if (!string.IsNullOrEmpty(key) && data.CustomNames.TryGetValue(key, out name))
                return name;

            return item?.info?.displayName?.english ?? "Предмет";
        }

        private string GetDisplayName(Item item)
        {
            string name = GetCustomName(item);

            if (IsIndividuallyProtected(item))
                name += " " + ProtectedSuffix;

            return name;
        }

        private void UpdateItemName(Item item)
        {
            if (item == null)
                return;

            item.name = GetDisplayName(item);
            item.MarkDirty();
        }

        private void UpdateInventoryNames(Item item)
        {
            if (item == null)
                return;

            UpdateItemName(item);

            if (item.contents == null)
                return;

            foreach (Item child in item.contents.itemList)
                UpdateInventoryNames(child);
        }

        private void CmdNoDurability(BasePlayer player, string command, string[] args)
        {
            if (player == null || !player.IsConnected)
                return;

            if (!player.IsAdmin)
            {
                SendReply(player, "У тебя нет прав на использование этой команды.");
                return;
            }

            string[] commandArgs = args ?? Array.Empty<string>();

            Puts("[NoDurability DEBUG] command='" + command +
                 "', args='" + string.Join("|", commandArgs) + "'");

            if (commandArgs.Length > 0 &&
                string.Equals(commandArgs[0], "name", StringComparison.OrdinalIgnoreCase))
            {
                SetCustomName(player, commandArgs);
                return;
            }

            if (commandArgs.Length > 0)
            {
                SendReply(player, "Использование: /nd или /nd name Название предмета");
                return;
            }

            ToggleProtection(player);
        }

        private void ToggleProtection(BasePlayer player)
        {
            Item item = player.GetActiveItem();

            if (item == null)
            {
                SendReply(player, "Возьми предмет в руки.");
                return;
            }

            if (!item.hasCondition)
            {
                SendReply(player, "У этого предмета нет прочности.");
                return;
            }

            string key = GetItemKey(item);

            if (string.IsNullOrEmpty(key))
            {
                SendReply(player, "Не удалось определить предмет.");
                return;
            }

            if (data.ProtectedItems.Contains(key))
            {
                data.ProtectedItems.Remove(key);
                UpdateItemName(item);
                SaveData();
                SendReply(player, "Защита отключена: " + GetDisplayName(item));
                return;
            }

            data.ProtectedItems.Add(key);
            UpdateItemName(item);
            SaveData();
            SendReply(player, "Защита включена: " + GetDisplayName(item));
        }

        private void SetCustomName(BasePlayer player, string[] args)
        {
            if (args.Length < 2)
            {
                SendReply(player, "Использование: /nd name Название предмета");
                return;
            }

            Item item = player.GetActiveItem();

            if (item == null)
            {
                SendReply(player, "Возьми предмет в руки.");
                return;
            }

            string name = string.Join(" ", args, 1, args.Length - 1).Trim();

            if (string.IsNullOrWhiteSpace(name))
            {
                SendReply(player, "Название не может быть пустым.");
                return;
            }

            name = name.Replace(ProtectedSuffix, "").Trim();

            if (string.IsNullOrWhiteSpace(name))
            {
                SendReply(player, "Укажи корректное название.");
                return;
            }

            string key = GetItemKey(item);

            if (string.IsNullOrEmpty(key))
            {
                SendReply(player, "Не удалось определить предмет.");
                return;
            }

            data.CustomNames[key] = name;
            UpdateItemName(item);
            SaveData();

            SendReply(player, "Новое название: " + GetDisplayName(item));
        }

        private void OnLoseCondition(Item item, ref float amount)
        {
            if (item == null || amount <= 0f)
                return;

            if (IsIndividuallyProtected(item))
            {
                amount = 0f;
                return;
            }

            Item parent = item.parent?.parent;

            if (parent != null && IsIndividuallyProtected(parent))
                amount = 0f;
        }

        private void OnItemRemovedFromContainer(Item item, ItemContainer container)
        {
            if (item == null)
                return;

            Item parent = container?.parent;

            if (parent == null || !IsIndividuallyProtected(parent))
                return;

            if (IsIndividuallyProtected(item))
                return;

            string key = GetItemKey(item);
            string customName;

            if (!string.IsNullOrEmpty(key) && data.CustomNames.TryGetValue(key, out customName))
                item.name = customName;
            else
                item.name = null;

            item.MarkDirty();
        }

        private void OnItemAddedToContainer(Item item, ItemContainer container)
        {
            if (item == null)
                return;

            Item parent = container?.parent;

            if (parent != null && IsIndividuallyProtected(parent))
                UpdateItemName(item);
        }

        private void OnItemDropped(Item item, BaseEntity entity)
        {
            if (item != null)
                UpdateInventoryNames(item);
        }
    }
}
