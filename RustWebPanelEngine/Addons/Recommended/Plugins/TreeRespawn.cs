using System;
using System.Collections.Generic;
using Newtonsoft.Json;
using Oxide.Core;
using Rust;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("TreeRespawn", "Claude", "1.0.0")]
    [Description("Восстанавливает срубленные деревья на прежнем месте через заданное игровое время")]
    public class TreeRespawn : RustPlugin
    {
        #region Конфиг

        private PluginConfig config;

        private class PluginConfig
        {
            // 1 = один игровой час (для теста), 24 = игровые сутки, 48 = двое игровых суток
            [JsonProperty("RespawnDelayGameHours (24 = 1 игровые сутки, 48 = двое суток)")]
            public float RespawnDelayGameHours = 1f;

            [JsonProperty("CheckIntervalSeconds (как часто проверять таймеры, реальные секунды)")]
            public float CheckIntervalSeconds = 5f;

            [JsonProperty("BlockRadiusMeters (не возвращать дерево, если рядом построили постройку/предмет; 0 = не проверять)")]
            public float BlockRadiusMeters = 3f;

            [JsonProperty("MaxRespawnsPerCheck (лимит деревьев за одну проверку, чтобы не было лагов)")]
            public int MaxRespawnsPerCheck = 25;

            [JsonProperty("LogRespawns (писать в консоль о каждом восстановленном дереве)")]
            public bool LogRespawns = false;
        }

        protected override void LoadConfig()
        {
            base.LoadConfig();
            try
            {
                config = Config.ReadObject<PluginConfig>();
                if (config == null) throw new Exception("config is null");
            }
            catch
            {
                PrintError("Не удалось прочитать конфиг, создан конфиг по умолчанию.");
                LoadDefaultConfig();
            }

            if (config.RespawnDelayGameHours < 0f) config.RespawnDelayGameHours = 0f;
            if (config.CheckIntervalSeconds < 1f) config.CheckIntervalSeconds = 1f;
            if (config.MaxRespawnsPerCheck < 1) config.MaxRespawnsPerCheck = 1;
            SaveConfig();
        }

        protected override void LoadDefaultConfig() => config = new PluginConfig();

        protected override void SaveConfig() => Config.WriteObject(config, true);

        #endregion

        #region Данные

        private StoredData data;
        private bool dirty;

        private class StoredData
        {
            // Накопленное "игровое время" в часах (растёт вместе с внутриигровыми часами)
            public double GameClock;
            public List<TreeRecord> Trees = new List<TreeRecord>();
        }

        private class TreeRecord
        {
            public string Prefab;
            public float X, Y, Z;
            public float RX, RY, RZ;
            public double DueAt; // значение GameClock, при котором дерево нужно вернуть
        }

        private void LoadData()
        {
            try { data = Interface.Oxide.DataFileSystem.ReadObject<StoredData>(Name); }
            catch { data = null; }
            if (data == null) data = new StoredData();
            if (data.Trees == null) data.Trees = new List<TreeRecord>();
        }

        private void SaveData()
        {
            Interface.Oxide.DataFileSystem.WriteObject(Name, data);
            dirty = false;
        }

        private void SaveIfDirty()
        {
            if (dirty) SaveData();
        }

        #endregion

        #region Игровое время

        private float lastHour = -1f;

        private float GetHour()
        {
            var sky = TOD_Sky.Instance;
            return sky == null ? -1f : sky.Cycle.Hour;
        }

        // Накапливаем прошедшие игровые часы. Если время на сервере стоит (env.progresstime false),
        // часы не идут и таймеры восстановления тоже стоят.
        private void UpdateClock()
        {
            float hour = GetHour();
            if (hour < 0f) return;

            if (lastHour >= 0f)
            {
                float delta = hour - lastHour;
                if (delta < -12f) delta += 24f;      // переход через полночь
                else if (delta < 0f) delta = 0f;     // время отмотали назад командой — игнорируем
                data.GameClock += delta;
                if (delta > 0f) dirty = true;
            }
            lastHour = hour;
        }

        #endregion

        #region Инициализация

        private void Init()
        {
            LoadData();
        }

        private void OnServerInitialized()
        {
            lastHour = GetHour();
            timer.Every(config.CheckIntervalSeconds, Tick);
            timer.Every(60f, SaveIfDirty);
            cmd.AddConsoleCommand("treerespawn.info", this, nameof(CmdInfo));
        }

        private void Unload()
        {
            if (data != null) SaveData();
        }

        private void OnServerSave()
        {
            UpdateClock();
            SaveData();
        }

        // Вайп карты — очищаем очередь восстановления
        private void OnNewSave(string filename)
        {
            data = new StoredData();
            lastHour = -1f;
            SaveData();
            Puts("Новый вайп: очередь восстановления деревьев очищена.");
        }

        #endregion

        #region Логика

        private void OnEntityKill(BaseNetworkable entity)
        {
            var tree = entity as TreeEntity;
            if (tree == null || Interface.Oxide.IsShuttingDown) return;

            UpdateClock();

            Vector3 pos = tree.transform.position;
            Vector3 rot = tree.transform.rotation.eulerAngles;

            // защита от дублей на одном и том же месте
            foreach (var r in data.Trees)
            {
                if (Vector3.Distance(new Vector3(r.X, r.Y, r.Z), pos) < 0.5f) return;
            }

            data.Trees.Add(new TreeRecord
            {
                Prefab = tree.PrefabName,
                X = pos.x, Y = pos.y, Z = pos.z,
                RX = rot.x, RY = rot.y, RZ = rot.z,
                DueAt = data.GameClock + config.RespawnDelayGameHours
            });
            dirty = true;
        }

        private void Tick()
        {
            UpdateClock();
            if (data.Trees.Count == 0) return;

            int spawned = 0;
            for (int i = data.Trees.Count - 1; i >= 0; i--)
            {
                var rec = data.Trees[i];
                if (rec.DueAt > data.GameClock) continue;

                RespawnTree(rec);
                data.Trees.RemoveAt(i);
                dirty = true;

                if (++spawned >= config.MaxRespawnsPerCheck) break;
            }
        }

        private void RespawnTree(TreeRecord rec)
        {
            var pos = new Vector3(rec.X, rec.Y, rec.Z);

            if (IsAreaOccupied(pos))
            {
                if (config.LogRespawns) Puts($"Дерево в {pos} не восстановлено: место занято постройкой.");
                return;
            }

            var entity = GameManager.server.CreateEntity(rec.Prefab, pos, Quaternion.Euler(rec.RX, rec.RY, rec.RZ), true);
            if (entity == null)
            {
                PrintWarning($"Не удалось создать префаб {rec.Prefab}");
                return;
            }

            entity.Spawn();
            if (config.LogRespawns) Puts($"Дерево восстановлено в {pos}");
        }

        private bool IsAreaOccupied(Vector3 pos)
        {
            if (config.BlockRadiusMeters <= 0f) return false;

            var found = new List<BaseEntity>();
            Vis.Entities(pos, config.BlockRadiusMeters, found, Layers.Mask.Construction | Layers.Mask.Deployed);
            return found.Count > 0;
        }

        #endregion

        #region Команды

        // Консоль сервера / F1 у админа: treerespawn.info
        private void CmdInfo(ConsoleSystem.Arg arg)
        {
            if (!arg.IsAdmin) return;

            UpdateClock();

            string next = "-";
            if (data.Trees.Count > 0)
            {
                double min = double.MaxValue;
                foreach (var r in data.Trees) if (r.DueAt < min) min = r.DueAt;
                next = Math.Max(0, min - data.GameClock).ToString("0.00") + " игр. ч.";
            }

            arg.ReplyWith(
                $"TreeRespawn: задержка = {config.RespawnDelayGameHours} игр. ч.; " +
                $"деревьев в очереди = {data.Trees.Count}; " +
                $"ближайшее через {next}; " +
                $"текущий час на сервере = {GetHour():0.0}");
        }

        #endregion
    }
}