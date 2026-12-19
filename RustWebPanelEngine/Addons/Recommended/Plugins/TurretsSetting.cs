// Механизм целей ПВО для вертолётов (компонент ISamSiteTarget, хук OnSamSiteTargetScan, упреждение при прицеливании)
// адаптирован из плагина Heli Sams (WhiteThunder & Whispers88, лицензия MIT).

using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using Newtonsoft.Json;
using Oxide.Core;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("TurretsSetting", "Jack Nova", "3.2.0")]
    [Description("Настройка турелей и ПВО в зоне шкафов админов и игроков с правом: дальность по людям и животным, стрельба по диким животным без расхода патронов и износа, отключение интерференции, ПВО по вертолётам с NPC")]
    class TurretsSetting : RustPlugin
    {
        #region Config

        private Configuration config;

        private class Configuration
        {
            [JsonProperty("Общие")]
            public GeneralSettings General = new GeneralSettings();

            [JsonProperty("Автоматические турели")]
            public TurretSettings Turrets = new TurretSettings();

            [JsonProperty("ПВО (SAM Site)")]
            public SamSettings Sam = new SamSettings();
        }

        private class GeneralSettings
        {
            [JsonProperty("Применять настройки ко ВСЕМ турелям и ПВО на сервере (игнорировать шкафы)")]
            public bool ApplyToAll = false;

            [JsonProperty("Шкафы администраторов сервера всегда создают зону настроек")]
            public bool AdminsAlwaysAllowed = true;

            [JsonProperty("Интервал проверки зон шкафов и прав (сек)")]
            public float ZoneCheckInterval = 5f;

            [JsonProperty("Интервал сканирования животных турелями (сек)")]
            public float ScanInterval = 0.5f;

            [JsonProperty("Отладка в консоль сервера")]
            public bool Debug = false;
        }

        private class TurretSettings
        {
            [JsonProperty("Дальность стрельбы по людям (м, 0 = ванильная)")]
            public float PlayerRange = 0f;

            [JsonProperty("Отключить интерференцию турелей (турели в зоне не глушат друг друга)")]
            public bool DisableInterference = false;

            [JsonProperty("Стрелять по диким животным")]
            public bool ShootAnimals = true;

            [JsonProperty("Дальность стрельбы по животным (м, 0 = ванильная)")]
            public float AnimalRange = 0f;

            [JsonProperty("Требовать прямую видимость животного (не стрелять через стены)")]
            public bool RequireLineOfSight = true;

            [JsonProperty("Не тратить патроны при стрельбе по животным")]
            public bool FreeAmmo = true;

            [JsonProperty("Не изнашивать оружие турели при стрельбе по животным")]
            public bool NoWeaponWear = true;

            [JsonProperty("Имена префабов животных (в дополнение к любым BaseNpc)")]
            public List<string> AnimalPrefabs = new List<string>
            {
                "wolf", "wolf2", "bear", "polarbear", "bear_polar", "boar", "stag",
                "chicken", "panther", "tiger", "crocodile", "snake"
            };

            [JsonProperty("Игнорировать животных с этими именами префабов (например: chicken, boar)")]
            public List<string> IgnoredAnimals = new List<string>();
        }

        private class HeliSettings
        {
            [JsonProperty("ПВО в зоне стреляет по этому вертолёту")]
            public bool Enabled = false;

            [JsonProperty("Дальность обнаружения (м)")]
            public float Range = 150f;

            [JsonProperty("Множитель скорости ракет")]
            public float RocketSpeedMultiplier = 1f;

            [JsonProperty("Множитель урона ракет")]
            public float DamageMultiplier = 4f;

            [JsonProperty("Пауза между залпами (сек)")]
            public float BurstSeconds = 5f;
        }

        private class SamSettings
        {
            [JsonProperty("Дальность обнаружения техники (м, 0 = ванильная)")]
            public float VehicleRange = 0f;

            [JsonProperty("Дальность обнаружения ракет (м, 0 = ванильная)")]
            public float MissileRange = 0f;

            [JsonProperty("ПВО тратит ракеты при стрельбе (false = ракеты не расходуются)")]
            public bool SpendMissiles = true;

            [JsonProperty("Патрульный вертолёт")]
            public HeliSettings PatrolHeli = new HeliSettings { RocketSpeedMultiplier = 1.5f };

            [JsonProperty("Chinook с NPC (CH47)")]
            public HeliSettings Ch47Npc = new HeliSettings();
        }

        protected override void LoadDefaultConfig()
        {
            config = new Configuration();
            SaveConfig();
        }

        protected override void LoadConfig()
        {
            base.LoadConfig();
            try
            {
                config = Config.ReadObject<Configuration>();
                if (config == null) throw new System.Exception();

                if (config.General == null) config.General = new GeneralSettings();
                if (config.Turrets == null) config.Turrets = new TurretSettings();
                if (config.Sam == null) config.Sam = new SamSettings();
                if (config.Sam.PatrolHeli == null) config.Sam.PatrolHeli = new HeliSettings { RocketSpeedMultiplier = 1.5f };
                if (config.Sam.Ch47Npc == null) config.Sam.Ch47Npc = new HeliSettings();

                SaveConfig(); // дописать новые параметры в файл
            }
            catch
            {
                PrintWarning("Конфиг повреждён, создан новый");
                LoadDefaultConfig();
            }
        }

        protected override void SaveConfig() => Config.WriteObject(config, true);

        #endregion

        #region Fields

        private const string PermUse = "turretssetting.use";
        private const string Ch47NpcPrefab = "assets/prefabs/npc/ch47/ch47scientists.entity.prefab";

        // Минимум патронов в магазине, при котором турель начинает стрелять по животному
        // (за интервал возврата патронов турель успевает выстрелить 1-2 раза, чтобы не дойти до перезарядки)
        private const int MinMagazineToEngage = 3;
        private const float RefundInterval = 0.1f;
        private const float InterferenceInterval = 1f;

        // Больше стольких ракет за один шаг возврата ПВО не потратит; большая разница - это игрок забрал ракеты, их не возвращаем
        private const int MaxMissileRestorePerTick = 2;

        // Исходные (ванильные) параметры турели
        private class TurretState
        {
            public float Sight;
            public SphereCollider Trigger;
            public float TriggerRadius;
            public bool Active; // турель стоит в зоне шкафа с настройками
        }

        // Состояние турели на момент начала стрельбы по животному
        private class EngageState
        {
            public int Ammo;
            public Item WeaponItem;
            public float Condition;
        }

        // Поле дальности у SamSite (ищется через рефлексию, т.к. набор полей отличается между версиями Rust)
        private class SamField
        {
            public FieldInfo Field;
            public bool Missile;
        }

        private class SamState
        {
            public Dictionary<SamField, float> Original = new Dictionary<SamField, float>();
            public bool Active; // ПВО стоит в зоне шкафа с настройками
            public Dictionary<int, int> Baseline; // сколько ракет лежало в ПВО до начала стрельбы (itemid -> количество)
        }

        private static readonly string[] SamVehicleFieldNames = { "scanRadius", "vehicleScanRadius" };
        private static readonly string[] SamMissileFieldNames = { "missileScanRadius" };

        private readonly Dictionary<AutoTurret, TurretState> turrets = new Dictionary<AutoTurret, TurretState>();
        private readonly Dictionary<SamSite, SamState> samSites = new Dictionary<SamSite, SamState>();
        private readonly HashSet<BaseCombatEntity> animals = new HashSet<BaseCombatEntity>();
        private readonly Dictionary<AutoTurret, EngageState> engaged = new Dictionary<AutoTurret, EngageState>();
        private readonly Dictionary<ulong, bool> ownerCache = new Dictionary<ulong, bool>();
        private readonly List<AutoTurret> deadTurrets = new List<AutoTurret>();
        private readonly List<SamSite> deadSams = new List<SamSite>();
        private readonly List<AutoTurret> engagedToRemove = new List<AutoTurret>();
        private readonly List<SamField> samFields = new List<SamField>();
        private readonly Dictionary<int, int> itemCounts = new Dictionary<int, int>();

        // Создаётся сразу: OnEntitySpawned вызывается при старте сервера раньше OnServerInitialized
        private readonly HashSet<string> animalNames = new HashSet<string>();

        // Методы флагов и запуска турели ищутся через рефлексию: в новых версиях Rust SetFlag удалён (StartSetFlags),
        // а внутренности турелей меняются - так плагин компилируется при любой версии
        private MethodInfo setFlagMethod;
        private MethodInfo startSetFlagsMethod;
        private MethodInfo initiateStartupMethod;

        private uint ch47NpcPrefabId;

        private Timer scanTimer;
        private Timer refundTimer;
        private Timer zoneTimer;
        private Timer interferenceTimer;
        private float lastDebugLog;
        private int interferenceFixed;

        private bool RefundEnabled => config.Turrets.FreeAmmo || config.Turrets.NoWeaponWear;

        #endregion

        #region Oxide hooks

        private void Init()
        {
            permission.RegisterPermission(PermUse, this);

            animalNames.Clear();
            foreach (var name in config.Turrets.AnimalPrefabs)
            {
                if (!string.IsNullOrEmpty(name)) animalNames.Add(name.ToLower());
            }

            var flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

            samFields.Clear();
            foreach (var name in SamVehicleFieldNames) AddSamField(name, false, flags);
            foreach (var name in SamMissileFieldNames) AddSamField(name, true, flags);

            foreach (var method in typeof(BaseEntity).GetMethods(flags))
            {
                if (method.Name == "StartSetFlags" && startSetFlagsMethod == null) startSetFlagsMethod = method;

                if (method.Name == "SetFlag" && setFlagMethod == null)
                {
                    var p = method.GetParameters();
                    if (p.Length >= 2 && p[0].ParameterType == typeof(BaseEntity.Flags) && p[1].ParameterType == typeof(bool))
                        setFlagMethod = method;
                }
            }

            initiateStartupMethod = typeof(AutoTurret).GetMethod("InitiateStartup", flags, null, System.Type.EmptyTypes, null);
        }

        private void AddSamField(string name, bool missile, BindingFlags flags)
        {
            var field = typeof(SamSite).GetField(name, flags);
            if (field != null && field.FieldType == typeof(float))
                samFields.Add(new SamField { Field = field, Missile = missile });
        }

        private void OnServerInitialized()
        {
            ownerCache.Clear();
            ch47NpcPrefabId = StringPool.Get(Ch47NpcPrefab);

            foreach (var entity in BaseNetworkable.serverEntities)
            {
                TryAddTurret(entity as AutoTurret);
                TryAddSam(entity as SamSite);
                TryAddAnimal(entity as BaseCombatEntity);
                TryAddHeliTarget(entity as BaseEntity);
            }

            scanTimer = timer.Every(Mathf.Max(0.2f, config.General.ScanInterval), ScanTurrets);
            refundTimer = timer.Every(RefundInterval, RefundState);
            zoneTimer = timer.Every(Mathf.Max(1f, config.General.ZoneCheckInterval), RefreshZones);
            interferenceTimer = timer.Every(InterferenceInterval, CheckInterference);

            Puts($"Загружено: турелей {turrets.Count} (в зонах {turrets.Values.Count(s => s.Active)}), " +
                 $"ПВО {samSites.Count} (в зонах {samSites.Values.Count(s => s.Active)}), животных {animals.Count}. " +
                 $"Поля дальности ПВО: {(samFields.Count > 0 ? string.Join(", ", samFields.Select(f => f.Field.Name).ToArray()) : "не найдены")}");
        }

        private void Unload()
        {
            scanTimer?.Destroy();
            refundTimer?.Destroy();
            zoneTimer?.Destroy();
            interferenceTimer?.Destroy();

            // Возвращаем ванильные значения
            foreach (var pair in turrets)
            {
                var turret = pair.Key;
                var state = pair.Value;
                if (turret == null || turret.IsDestroyed) continue;

                turret.sightRange = state.Sight;
                if (state.Trigger != null) state.Trigger.radius = state.TriggerRadius;
            }

            foreach (var pair in samSites)
            {
                var sam = pair.Key;
                if (sam == null || sam.IsDestroyed) continue;

                foreach (var orig in pair.Value.Original)
                    SetSamField(sam, orig.Key, orig.Value);
            }

            // Убираем компоненты целей ПВО с вертолётов
            foreach (var target in HeliSamTarget.All.ToList())
            {
                if (target != null) UnityEngine.Object.DestroyImmediate(target);
            }
            HeliSamTarget.All.Clear();

            turrets.Clear();
            samSites.Clear();
            animals.Clear();
            engaged.Clear();
            ownerCache.Clear();
        }

        private void OnEntitySpawned(BaseNetworkable entity)
        {
            TryAddTurret(entity as AutoTurret);
            TryAddSam(entity as SamSite);
            TryAddAnimal(entity as BaseCombatEntity);
            TryAddHeliTarget(entity as BaseEntity);
        }

        private void OnEntityKill(BaseNetworkable entity)
        {
            var turret = entity as AutoTurret;
            if (turret != null)
            {
                turrets.Remove(turret);
                engaged.Remove(turret);
            }

            var sam = entity as SamSite;
            if (sam != null) samSites.Remove(sam);

            var combat = entity as BaseCombatEntity;
            if (combat != null) animals.Remove(combat);

            if (entity is PatrolHelicopter || entity is CH47Helicopter)
            {
                var target = entity.GetComponent<HeliSamTarget>();
                if (target != null) UnityEngine.Object.DestroyImmediate(target);
            }
        }

        // Ограничение дальности: турель может видеть дальше (если дальность по животным больше),
        // а по людям должна стрелять только в пределах своей дальности по людям
        private object OnTurretTarget(AutoTurret turret, BaseCombatEntity target)
        {
            if (turret == null || target == null) return null;

            TurretState state;
            if (!turrets.TryGetValue(turret, out state) || !state.Active) return null;

            float limit = target is BasePlayer ? PlayerRange(state) : state.Sight;
            if (turret.sightRange <= limit) return null;

            Vector3 origin = turret.eyePos != null ? turret.eyePos.position : turret.transform.position;
            if (Vector3.Distance(origin, target.transform.position) > limit) return true;

            return null;
        }

        #endregion

        #region SAM vs helicopters

        // Добавляем в список целей ПВО вертолёты, но только для ПВО игроков в зоне настроек (монументные ПВО остаются ванильными)
        private void OnSamSiteTargetScan(SamSite samSite, List<SamSite.ISamSiteTarget> targetList)
        {
            if (HeliSamTarget.All.Count == 0 || samSite == null || samSite.staticRespawn || samSite.IsInDefenderMode()) return;

            SamState state;
            if (!samSites.TryGetValue(samSite, out state) || !state.Active) return;

            Vector3 position = samSite.transform.position;

            foreach (var target in HeliSamTarget.All)
            {
                if (target == null) continue;
                if ((position - target.Position).sqrMagnitude <= target.RangeSqr)
                    targetList.Add(target);
            }
        }

        // Упреждение: целимся в предсказанную точку, т.к. вертолёты движутся быстро
        private void CanSamSiteShoot(SamSite samSite)
        {
            var target = samSite.currentTarget as HeliSamTarget;
            if (target == null || target.Entity == null) return;

            Vector3 velocity;
            var patrol = target.Entity as PatrolHelicopter;

            if (patrol != null && patrol.myAI != null)
            {
                velocity = patrol.myAI.GetLastMoveDir() * patrol.myAI.GetMoveSpeed() * 1.25f;
            }
            else
            {
                var body = target.GetComponent<Rigidbody>();
                velocity = body != null ? body.velocity : target.Entity.GetWorldVelocity();
            }

            Vector3 estimated = PredictedPos(target.Entity, samSite, velocity, target.TargetType.speedMultiplier);
            samSite.currentAimDir = (estimated - samSite.eyePoint.transform.position).normalized;
        }

        private void OnEntityTakeDamage(PatrolHelicopter heli, HitInfo info)
        {
            ScaleSamDamage(info, config.Sam.PatrolHeli.DamageMultiplier);
        }

        private void OnEntityTakeDamage(CH47Helicopter ch47, HitInfo info)
        {
            if (ch47 != null && ch47.prefabID == ch47NpcPrefabId)
                ScaleSamDamage(info, config.Sam.Ch47Npc.DamageMultiplier);
        }

        private void ScaleSamDamage(HitInfo info, float multiplier)
        {
            if (info == null || multiplier <= 1f) return;
            if (!(info.Initiator is SamSite)) return;

            info.damageTypes.ScaleAll(multiplier);
        }

        private Vector3 PredictedPos(BaseEntity target, SamSite samSite, Vector3 targetVelocity, float projectileSpeedMultiplier)
        {
            Vector3 targetPos = target.CenterPoint();
            Vector3 displacement = targetPos - samSite.eyePoint.transform.position;
            float projectileSpeed = samSite.projectileTest.Get().GetComponent<ServerProjectile>().speed * projectileSpeedMultiplier;
            float targetMoveAngle = Vector3.Angle(-displacement, targetVelocity) * Mathf.Deg2Rad;

            if (targetVelocity.magnitude == 0f ||
                (targetVelocity.magnitude > projectileSpeed &&
                 Mathf.Sin(targetMoveAngle) / projectileSpeed > Mathf.Cos(targetMoveAngle) / targetVelocity.magnitude))
                return targetPos;

            float shootAngle = Mathf.Asin(Mathf.Sin(targetMoveAngle) * targetVelocity.magnitude / projectileSpeed);
            Vector3 result = targetPos + targetVelocity * displacement.magnitude / Mathf.Sin(Mathf.PI - targetMoveAngle - shootAngle)
                             * Mathf.Sin(shootAngle) / targetVelocity.magnitude;

            return float.IsNaN(result.x) || float.IsNaN(result.y) || float.IsNaN(result.z) ? targetPos : result;
        }

        private void TryAddHeliTarget(BaseEntity entity)
        {
            if (entity == null) return;

            var patrol = entity as PatrolHelicopter;
            if (patrol != null)
            {
                if (config.Sam.PatrolHeli.Enabled) AddHeliTarget(patrol, config.Sam.PatrolHeli, true);
                return;
            }

            var ch47 = entity as CH47Helicopter;
            if (ch47 != null && ch47NpcPrefabId != 0u && ch47.prefabID == ch47NpcPrefabId && config.Sam.Ch47Npc.Enabled)
                AddHeliTarget(ch47, config.Sam.Ch47Npc, false);
        }

        private void AddHeliTarget(BaseEntity entity, HeliSettings settings, bool addCollider)
        {
            if (entity.GetComponent<HeliSamTarget>() != null) return;

            var target = entity.gameObject.AddComponent<HeliSamTarget>();
            target.Setup(entity, settings, addCollider);

            if (config.General.Debug) Puts($"Вертолёт добавлен в цели ПВО: {entity.ShortPrefabName}");
        }

        // Цель для ПВО (адаптировано из Heli Sams)
        private class HeliSamTarget : FacepunchBehaviour, SamSite.ISamSiteTarget
        {
            public static readonly HashSet<HeliSamTarget> All = new HashSet<HeliSamTarget>();

            public BaseEntity Entity;
            public float RangeSqr;

            private SamSite.SamTargetType targetType;
            private GameObject child;
            private Transform entityTransform;

            public void Setup(BaseEntity entity, HeliSettings settings, bool addCollider)
            {
                Entity = entity;
                entityTransform = entity.transform;
                RangeSqr = settings.Range * settings.Range;
                targetType = new SamSite.SamTargetType(settings.Range, settings.RocketSpeedMultiplier, settings.BurstSeconds);

                // Патрульному вертолёту нужен коллайдер на слое транспорта, иначе ракета ПВО не засчитает попадание
                if (addCollider)
                {
                    child = new GameObject("TurretsSettingSamTarget");
                    child.transform.SetParent(entityTransform, false);
                    child.layer = (int)Rust.Layer.Vehicle_World;
                    child.AddComponent<SphereCollider>();
                }

                All.Add(this);
            }

            private void OnDestroy()
            {
                if (child != null) DestroyImmediate(child);
                All.Remove(this);
            }

            public SamSite.SamTargetType TargetType => targetType;

            public Vector3 Position => entityTransform.position;

            public SamSite.SamTargetType SAMTargetType => targetType;

            public bool isClient => false;

            // Решение, стрелять ли именно этому ПВО, принимается в OnSamSiteTargetScan (монументные ПВО сюда не попадают)
            public bool IsValidSAMTarget(bool isStaticSamSite) => !isStaticSamSite;

            public Vector3 CenterPoint() => Entity.CenterPoint();

            public Vector3 GetWorldVelocity() => Entity.GetWorldVelocity();

            public bool IsVisible(Vector3 position, float distance) => Entity.IsVisible(position, distance);
        }

        #endregion

        #region Interference

        // Интерференция помечает турель флагом OnFire (электрическое свечение). В зоне настроек снимаем флаг и запускаем турель
        private void CheckInterference()
        {
            if (!config.Turrets.DisableInterference) return;

            int fixedNow = 0;

            foreach (var pair in turrets)
            {
                var turret = pair.Key;
                if (!pair.Value.Active || turret == null || turret.IsDestroyed) continue;
                if (!turret.HasFlag(BaseEntity.Flags.OnFire)) continue;

                if (!SetEntityFlag(turret, BaseEntity.Flags.OnFire, false)) continue;

                if (initiateStartupMethod != null && !turret.IsOnline())
                {
                    try { initiateStartupMethod.Invoke(turret, null); }
                    catch { }
                }

                fixedNow++;
            }

            interferenceFixed += fixedNow;

            if (fixedNow > 0 && config.General.Debug)
                Puts($"Интерференция снята у турелей: {fixedNow} (всего с запуска {interferenceFixed})");
        }

        private bool SetEntityFlag(BaseEntity entity, BaseEntity.Flags flag, bool value)
        {
            try
            {
                // Новый API Rust: using (var f = StartSetFlags(mode)) { f.Set(flag, value); }
                if (startSetFlagsMethod != null)
                {
                    var scope = startSetFlagsMethod.Invoke(entity, BuildArguments(startSetFlagsMethod));
                    if (scope == null) return false;

                    MethodInfo setMethod = null;
                    foreach (var method in scope.GetType().GetMethods(BindingFlags.Instance | BindingFlags.Public))
                    {
                        if (method.Name != "Set") continue;
                        var p = method.GetParameters();
                        if (p.Length >= 2 && p[0].ParameterType == typeof(BaseEntity.Flags) && p[1].ParameterType == typeof(bool))
                        {
                            setMethod = method;
                            break;
                        }
                    }

                    if (setMethod != null)
                    {
                        var args = BuildArguments(setMethod);
                        args[0] = flag;
                        args[1] = value;
                        setMethod.Invoke(scope, args);
                    }

                    var disposable = scope as System.IDisposable;
                    if (disposable != null) disposable.Dispose();

                    return setMethod != null;
                }

                // Старый API
                if (setFlagMethod != null)
                {
                    var args = BuildArguments(setFlagMethod);
                    args[0] = flag;
                    args[1] = value;
                    setFlagMethod.Invoke(entity, args);
                    return true;
                }
            }
            catch (System.Exception ex)
            {
                if (config.General.Debug) Puts($"Не удалось изменить флаг: {ex.Message}");
            }

            return false;
        }

        // Заполняем аргументы метода значениями по умолчанию (для enum режима обновления выбираем SendNetworkUpdate_Flags)
        private object[] BuildArguments(MethodInfo method)
        {
            var parameters = method.GetParameters();
            var args = new object[parameters.Length];

            for (int i = 0; i < parameters.Length; i++)
            {
                var type = parameters[i].ParameterType;

                if (type.IsEnum)
                {
                    try { args[i] = System.Enum.Parse(type, "SendNetworkUpdate_Flags"); }
                    catch { args[i] = System.Activator.CreateInstance(type); }
                }
                else if (parameters[i].HasDefaultValue && parameters[i].DefaultValue != System.DBNull.Value && parameters[i].DefaultValue != null)
                {
                    args[i] = parameters[i].DefaultValue;
                }
                else if (type.IsValueType)
                {
                    args[i] = System.Activator.CreateInstance(type);
                }
            }

            return args;
        }

        #endregion

        #region Commands

        [ConsoleCommand("ts.debug")]
        private void CmdDebug(ConsoleSystem.Arg arg)
        {
            if (arg.Connection != null && !arg.IsAdmin) return;

            config.General.Debug = !config.General.Debug;
            SaveConfig();
            arg.ReplyWith($"TurretsSetting debug: {(config.General.Debug ? "ВКЛ" : "ВЫКЛ")}");

            if (!config.General.Debug) return;

            arg.ReplyWith($"Турелей: {turrets.Count} (в зонах {turrets.Values.Count(s => s.Active)}), " +
                          $"ПВО: {samSites.Count} (в зонах {samSites.Values.Count(s => s.Active)}), животных: {animals.Count}, целей-вертолётов: {HeliSamTarget.All.Count}");

            arg.ReplyWith($"Флаги: StartSetFlags {(startSetFlagsMethod != null ? "найден" : "нет")}, SetFlag {(setFlagMethod != null ? "найден" : "нет")}, " +
                          $"InitiateStartup {(initiateStartupMethod != null ? "найден" : "нет")}; " +
                          $"турелей с флагом интерференции в зонах: {turrets.Count(p => p.Value.Active && p.Key != null && p.Key.HasFlag(BaseEntity.Flags.OnFire))}, снято с запуска: {interferenceFixed}");

            foreach (var pair in turrets.Where(p => p.Key != null).Take(5))
            {
                var turret = pair.Key;
                var priv = turret.GetBuildingPrivilege();
                arg.ReplyWith($"  Турель {turret.net.ID}: в зоне {(pair.Value.Active ? "ДА" : "нет")}, шкаф {(priv != null ? "владелец " + priv.OwnerID : "не найден")}, " +
                              $"ваниль {pair.Value.Sight} м, сейчас {turret.sightRange} м, триггер {(pair.Value.Trigger != null ? "найден" : "НЕ найден")}, " +
                              $"интерференция {(turret.HasFlag(BaseEntity.Flags.OnFire) ? "ДА" : "нет")}");
            }

            arg.ReplyWith($"ПВО в зонах: ракеты {(config.Sam.SpendMissiles ? "тратятся (ваниль)" : "НЕ тратятся")}, " +
                          $"сейчас стреляют: {samSites.Count(p => p.Value.Active && p.Key != null && p.Key.currentTarget != null)}");

            foreach (var pair in samSites.Where(p => p.Key != null).Take(5))
            {
                var sam = pair.Key;
                var fields = pair.Value.Original.Select(o => $"{o.Key.Field.Name}: {o.Value} -> {o.Key.Field.GetValue(sam)}").ToArray();
                arg.ReplyWith($"  ПВО {sam.net.ID}: в зоне {(pair.Value.Active ? "ДА" : "нет")}, {string.Join(", ", fields)}");
            }

            foreach (var animal in animals.Where(a => a != null).Take(15))
                arg.ReplyWith($"  {animal.ShortPrefabName} ({animal.GetType().Name}) owner={animal.OwnerID} pos={animal.transform.position}");
        }

        #endregion

        #region Zones

        // Зона настроек: турель/ПВО принадлежит постройке, шкаф которой поставил админ или игрок с правом turretssetting.use
        private bool IsInZone(BaseEntity entity)
        {
            if (config.General.ApplyToAll) return true;
            if (entity == null) return false;

            BuildingPrivlidge priv = null;
            try { priv = entity.GetBuildingPrivilege(); }
            catch { }

            if (priv == null) return false;

            ulong owner = priv.OwnerID;
            bool allowed;
            if (!ownerCache.TryGetValue(owner, out allowed))
            {
                allowed = IsPrivilegedOwner(owner);
                ownerCache[owner] = allowed;
            }

            return allowed;
        }

        private bool IsPrivilegedOwner(ulong id)
        {
            if (id == 0UL) return false;

            string sid = id.ToString();
            if (permission.UserHasPermission(sid, PermUse)) return true;

            if (config.General.AdminsAlwaysAllowed)
            {
                if (ServerUsers.Is(id, ServerUsers.UserGroup.Owner) || ServerUsers.Is(id, ServerUsers.UserGroup.Moderator)) return true;
                if (permission.UserHasGroup(sid, "admin")) return true;
            }

            return false;
        }

        // Периодически пересчитываем, какие турели и ПВО попадают в зону (шкафы ставят/ломают, права выдают/забирают)
        private void RefreshZones()
        {
            ownerCache.Clear();
            int changed = 0;

            foreach (var pair in turrets)
            {
                var turret = pair.Key;
                var state = pair.Value;
                if (turret == null || turret.IsDestroyed) continue;

                bool active = IsInZone(turret);
                if (active == state.Active) continue;

                state.Active = active;
                ApplyTurretRange(turret, state);
                if (!active) engaged.Remove(turret);
                changed++;
            }

            foreach (var pair in samSites)
            {
                var sam = pair.Key;
                var state = pair.Value;
                if (sam == null || sam.IsDestroyed) continue;

                bool active = IsInZone(sam);
                if (active == state.Active) continue;

                state.Active = active;
                ApplySam(sam, state);
                changed++;
            }

            if (changed > 0 && config.General.Debug)
                Puts($"Зоны обновлены, изменений: {changed}");
        }

        #endregion

        #region Ranges

        private float PlayerRange(TurretState state) =>
            config.Turrets.PlayerRange > 0f ? config.Turrets.PlayerRange : state.Sight;

        private float AnimalRange(TurretState state) =>
            config.Turrets.AnimalRange > 0f ? config.Turrets.AnimalRange : state.Sight;

        private void TryAddTurret(AutoTurret turret)
        {
            // Турели NPC (бандитский лагерь и т.п.) не трогаем
            if (turret == null || turret is NPCAutoTurret || turrets.ContainsKey(turret)) return;

            var state = new TurretState { Sight = turret.sightRange };

            foreach (var collider in turret.GetComponentsInChildren<SphereCollider>(true))
            {
                if (collider.isTrigger && collider.GetComponent<TriggerBase>() != null)
                {
                    state.Trigger = collider;
                    state.TriggerRadius = collider.radius;
                    break;
                }
            }

            state.Active = IsInZone(turret);
            turrets[turret] = state;
            ApplyTurretRange(turret, state);
        }

        // Дальность обзора турели = максимум из дальности по людям и по животным (только в зоне, иначе ваниль)
        private void ApplyTurretRange(AutoTurret turret, TurretState state)
        {
            float wanted = state.Sight;

            if (state.Active)
            {
                wanted = PlayerRange(state);
                if (config.Turrets.ShootAnimals) wanted = Mathf.Max(wanted, AnimalRange(state));
            }

            turret.sightRange = wanted;

            if (state.Trigger != null && state.Sight > 0f)
                state.Trigger.radius = state.TriggerRadius * (wanted / state.Sight);
        }

        private void TryAddSam(SamSite sam)
        {
            if (sam == null || samSites.ContainsKey(sam)) return;

            var state = new SamState();
            foreach (var samField in samFields)
            {
                try { state.Original[samField] = (float)samField.Field.GetValue(sam); }
                catch { }
            }

            state.Active = IsInZone(sam);
            samSites[sam] = state;
            ApplySam(sam, state);
        }

        private void ApplySam(SamSite sam, SamState state)
        {
            foreach (var pair in state.Original)
            {
                float wanted = pair.Key.Missile ? config.Sam.MissileRange : config.Sam.VehicleRange;
                float value = state.Active && wanted > 0f ? wanted : pair.Value;
                SetSamField(sam, pair.Key, value);
            }
        }

        private void SetSamField(SamSite sam, SamField samField, float value)
        {
            try { samField.Field.SetValue(sam, value); }
            catch (System.Exception ex)
            {
                if (config.General.Debug) Puts($"Не удалось изменить {samField.Field.Name} у ПВО: {ex.Message}");
            }
        }

        #endregion

        #region Animals

        private void TryAddAnimal(BaseCombatEntity entity)
        {
            if (entity == null || entity is BasePlayer || entity is BaseVehicle) return;

            string name = (entity.ShortPrefabName ?? "").ToLower();
            if (entity is BaseNpc || animalNames.Contains(name))
            {
                animals.Add(entity);
                if (config.General.Debug) Puts($"Животное добавлено: {name} ({entity.GetType().Name})");
            }
        }

        private void CleanupDead()
        {
            deadTurrets.Clear();
            foreach (var turret in turrets.Keys)
            {
                if (turret == null || turret.IsDestroyed) deadTurrets.Add(turret);
            }
            foreach (var turret in deadTurrets)
            {
                turrets.Remove(turret);
                engaged.Remove(turret);
            }

            deadSams.Clear();
            foreach (var sam in samSites.Keys)
            {
                if (sam == null || sam.IsDestroyed) deadSams.Add(sam);
            }
            foreach (var sam in deadSams) samSites.Remove(sam);

            animals.RemoveWhere(a => a == null || a.IsDestroyed || a.IsDead());
        }

        private void ScanTurrets()
        {
            CleanupDead();

            if (!config.Turrets.ShootAnimals || animals.Count == 0) return;

            int online = 0, inZone = 0, busy = 0, assigned = 0, tooFar = 0, notVisible = 0, lowAmmo = 0;

            foreach (var pair in turrets)
            {
                var turret = pair.Key;
                var state = pair.Value;

                // Вне зоны шкафа с настройками турель остаётся ванильной
                if (!state.Active) continue;
                inZone++;

                if (!turret.IsOnline()) continue;
                online++;

                // Если у турели уже есть цель (игрок в приоритете) - пропускаем
                if (turret.HasTarget()) { busy++; continue; }

                // Не берём животных в цель, если в магазине почти пусто: иначе турель начнёт перезарядку из инвентаря
                var weapon = turret.GetAttachedWeapon();
                if (config.Turrets.FreeAmmo && (weapon == null || weapon.primaryMagazine.contents < MinMagazineToEngage))
                {
                    lowAmmo++;
                    continue;
                }

                float range = AnimalRange(state);
                float rangeSqr = range * range;
                Vector3 origin = turret.eyePos != null ? turret.eyePos.position : turret.transform.position;

                BaseCombatEntity best = null;
                float bestDist = float.MaxValue;

                foreach (var animal in animals)
                {
                    if (!IsValidTarget(animal)) continue;

                    float dist = (animal.transform.position - origin).sqrMagnitude;
                    if (dist > rangeSqr) { tooFar++; continue; }
                    if (dist >= bestDist) continue;

                    if (config.Turrets.RequireLineOfSight && !turret.ObjectVisible(animal)) { notVisible++; continue; }

                    best = animal;
                    bestDist = dist;
                }

                if (best != null)
                {
                    // Запоминаем число патронов и прочность оружия до начала стрельбы по животному
                    if (RefundEnabled && weapon != null)
                    {
                        var item = weapon.GetItem();
                        engaged[turret] = new EngageState
                        {
                            Ammo = weapon.primaryMagazine.contents,
                            WeaponItem = item,
                            Condition = item != null ? item.condition : 0f
                        };
                    }

                    turret.SetTarget(best);
                    assigned++;
                    if (config.General.Debug)
                        Puts($"Турель {turret.net.ID} взяла в цель {best.ShortPrefabName}, дистанция {Mathf.Sqrt(bestDist):0.0} м, HasTarget после SetTarget: {turret.HasTarget()}");
                }
            }

            if (config.General.Debug && Time.realtimeSinceStartup - lastDebugLog >= 2f)
            {
                lastDebugLog = Time.realtimeSinceStartup;
                Puts($"Скан: турелей в зонах {inZone}/{turrets.Count}, онлайн {online}, с целью {busy}, мало патронов {lowAmmo}, животных {animals.Count}, назначено {assigned}, далеко {tooFar}, не видно {notVisible}");
            }
        }

        private void RefundState()
        {
            RefundSamMissiles();
            RefundTurrets();
        }

        // ПВО в зоне не расходует ракеты: пока у ПВО есть цель, возвращаем в инвентарь потраченные ракеты
        private void RefundSamMissiles()
        {
            if (config.Sam.SpendMissiles) return;

            foreach (var pair in samSites)
            {
                var sam = pair.Key;
                var state = pair.Value;
                if (sam == null || sam.IsDestroyed || !state.Active || sam.inventory == null) continue;

                itemCounts.Clear();
                foreach (var item in sam.inventory.itemList)
                {
                    int count;
                    itemCounts.TryGetValue(item.info.itemid, out count);
                    itemCounts[item.info.itemid] = count + item.amount;
                }

                // Пока цели нет - просто запоминаем, сколько ракет лежит в ПВО
                if (sam.currentTarget == null || state.Baseline == null)
                {
                    SetBaseline(state);
                    continue;
                }

                // Слишком большая недостача - это не выстрел, а игрок забрал ракеты: принимаем новое количество
                bool takenByPlayer = false;
                foreach (var baseline in state.Baseline)
                {
                    int current;
                    itemCounts.TryGetValue(baseline.Key, out current);
                    if (baseline.Value - current > MaxMissileRestorePerTick)
                    {
                        takenByPlayer = true;
                        break;
                    }
                }

                if (takenByPlayer)
                {
                    SetBaseline(state);
                    continue;
                }

                foreach (var baseline in state.Baseline)
                {
                    int current;
                    itemCounts.TryGetValue(baseline.Key, out current);

                    int deficit = baseline.Value - current;
                    if (deficit <= 0) continue;

                    var restored = ItemManager.CreateByItemID(baseline.Key, deficit);
                    if (restored != null && !restored.MoveToContainer(sam.inventory))
                        restored.Remove();
                }
            }
        }

        private void SetBaseline(SamState state)
        {
            if (state.Baseline == null) state.Baseline = new Dictionary<int, int>();
            else state.Baseline.Clear();

            foreach (var pair in itemCounts)
                state.Baseline[pair.Key] = pair.Value;
        }

        // Пока турель стреляет по животному, возвращаем патроны в магазин и прочность оружия
        private void RefundTurrets()
        {
            if (engaged.Count == 0) return;

            engagedToRemove.Clear();

            foreach (var pair in engaged)
            {
                var turret = pair.Key;
                var state = pair.Value;

                if (turret == null || turret.IsDestroyed)
                {
                    engagedToRemove.Add(turret);
                    continue;
                }

                var weapon = turret.GetAttachedWeapon();
                if (weapon != null)
                {
                    if (config.Turrets.FreeAmmo && weapon.primaryMagazine.contents < state.Ammo)
                        weapon.primaryMagazine.contents = state.Ammo;

                    if (config.Turrets.NoWeaponWear)
                    {
                        var item = weapon.GetItem();
                        // Возвращаем прочность только если это то же самое оружие, что было в начале
                        if (item != null && item == state.WeaponItem && item.condition < state.Condition)
                        {
                            item.condition = state.Condition;
                            item.MarkDirty();
                        }
                    }
                }

                // Цель сменилась на игрока, умерла или пропала - возврат больше не нужен
                var target = turret.target;
                if (target == null || target.IsDestroyed || target.IsDead() || !animals.Contains(target))
                    engagedToRemove.Add(turret);
            }

            foreach (var turret in engagedToRemove)
                engaged.Remove(turret);
        }

        private bool IsValidTarget(BaseCombatEntity animal)
        {
            if (animal == null || animal.IsDestroyed || animal.IsDead()) return false;

            // Животные с владельцем (прирученные другими плагинами) - не цель
            if (animal.OwnerID != 0UL) return false;

            if (config.Turrets.IgnoredAnimals.Count > 0)
            {
                string name = (animal.ShortPrefabName ?? "").ToLower();
                foreach (var ignored in config.Turrets.IgnoredAnimals)
                {
                    if (!string.IsNullOrEmpty(ignored) && name.Contains(ignored.ToLower())) return false;
                }
            }

            return true;
        }

        #endregion
    }
}
