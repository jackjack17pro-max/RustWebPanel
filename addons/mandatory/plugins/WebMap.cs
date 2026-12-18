using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Oxide.Core;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("WebMap", "Jack Nova", "1.11.0")]
    [Description("Отдаёт RT, ЛЭП, дороги, метро, Deep Sea, рельеф, игроков и NPC через RCON для HTML-карты панели, а также (по настройке) публичную карту для игроков по HTTP")]
    class WebMap : RustPlugin
    {
        const int Res = 384;          // разрешение рельефа
        const float NpcRadius = 250f; // NPC показываем только рядом с игроками
        readonly Dictionary<BaseEntity, string> kinds = new Dictionary<BaseEntity, string>();
        const float Ttl = 600f; // траектории живут 10 минут реального времени
        int spCount;
        class Rec { public string kind; public List<int> p = new List<int>(); public List<float> t = new List<float>(); public int[] s, e, dp; public List<int[]> ex; public float dead = -1f; }
        readonly Dictionary<BaseEntity, Rec> recs = new Dictionary<BaseEntity, Rec>();
        const int Chunk = 300000;
        byte[] img; int imgW; float imgScale = 0.5f; string renderErr = "";
        const float ImageScale = 1.0f; // масштаб текстуры карты (в игре по умолчанию 0.5): 1.0 — вдвое чётче по каждой стороне, ~5000 px; 1.5 — ещё чётче, но тяжелее для браузера

        // ---------- Метро (подземные рельсы) ----------
        List<int[]> metro = new List<int[]>();
        float metroY = float.NaN;   // максимальная высота подземных рельсов
        bool railsScanned;
        string railLog = "";

        static void ReadSplineArrays(object o, out Vector3[] pts, out Vector3[] tan)
        {
            pts = null; tan = null;
            var arrays = new List<KeyValuePair<string, Vector3[]>>();
            for (var t = o.GetType(); t != null && t != typeof(object); t = t.BaseType)
                foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                    if (f.FieldType == typeof(Vector3[]))
                    {
                        var v = f.GetValue(o) as Vector3[];
                        if (v != null) arrays.Add(new KeyValuePair<string, Vector3[]>(f.Name, v));
                    }
            foreach (var kv in arrays)
            {
                if (kv.Key == "points") pts = kv.Value;
                else if (kv.Key == "tangents") tan = kv.Value;
            }
            if (pts == null && arrays.Count > 0) pts = arrays[0].Value;
            if (tan == null && pts != null && arrays.Count > 1 && arrays[1].Value.Length == pts.Length) tan = arrays[1].Value;
        }

        // Кубический Эрмит по контрольным точкам; касательные нормализуются на длину хорды, чтобы не зависеть от их масштаба
        static int[] SampleSpline(Vector3[] p, Vector3[] t)
        {
            var a = new List<int>();
            for (int i = 0; i < p.Length - 1; i++)
            {
                Vector3 p0 = p[i], p1 = p[i + 1];
                float chord = Vector3.Distance(p0, p1);
                int steps = (t != null && chord > 8f) ? Mathf.Clamp((int)(chord / 8f), 2, 12) : 1;
                Vector3 m0 = Vector3.zero, m1 = Vector3.zero;
                if (steps > 1) { m0 = t[i].normalized * chord; m1 = t[i + 1].normalized * chord; }
                for (int s = 0; s < steps; s++)
                {
                    Vector3 q = p0;
                    if (steps > 1)
                    {
                        float u = (float)s / steps, u2 = u * u, u3 = u2 * u;
                        q = (2f * u3 - 3f * u2 + 1f) * p0 + (u3 - 2f * u2 + u) * m0 + (-2f * u3 + 3f * u2) * p1 + (u3 - u2) * m1;
                    }
                    int c = a.Count;
                    if (c >= 2) { float dx = q.x - a[c - 2], dz = q.z - a[c - 1]; if (dx * dx + dz * dz < 16f) continue; }
                    a.Add((int)q.x); a.Add((int)q.z);
                }
            }
            var last = p[p.Length - 1]; a.Add((int)last.x); a.Add((int)last.z);
            return a.ToArray();
        }

        void ScanRails()
        {
            if (railsScanned) return;
            railsScanned = true;
            metro = new List<int[]>();
            metroY = float.NaN;
            try
            {
                var type = typeof(BasePlayer).Assembly.GetTypes().FirstOrDefault(x => x.Name == "TrainTrackSpline");
                if (type == null) { railLog = "Тип TrainTrackSpline не найден в этой версии игры"; PrintWarning(railLog); return; }
                var all = UnityEngine.Object.FindObjectsOfType(type);
                int under = 0; float maxY = float.MinValue;
                foreach (var o in all)
                {
                    var c = o as Component; if (c == null) continue;
                    Vector3[] pts, tan;
                    ReadSplineArrays(o, out pts, out tan);
                    if (pts == null || pts.Length < 2) continue;
                    var wp = new Vector3[pts.Length];
                    var wt = (tan != null && tan.Length == pts.Length) ? new Vector3[pts.Length] : null;
                    float dy = 0f;
                    for (int i = 0; i < pts.Length; i++)
                    {
                        wp[i] = c.transform.TransformPoint(pts[i]);
                        if (wt != null) wt[i] = c.transform.TransformDirection(tan[i]);
                        dy += wp[i].y - TerrainMeta.HeightMap.GetHeight(wp[i]);
                    }
                    if (dy / pts.Length > -5f) continue; // наземный путь
                    under++;
                    foreach (var q in wp) if (q.y > maxY) maxY = q.y;
                    metro.Add(SampleSpline(wp, wt));
                }
                if (under > 0) metroY = maxY;
                var fields = new List<string>();
                for (var t = type; t != null && t != typeof(object); t = t.BaseType)
                    foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                        fields.Add(t.Name + "." + f.Name + ":" + f.FieldType.Name);
                railLog = "Сплайнов всего: " + all.Length + ", подземных: " + under + ", макс. высота рельсов метро: " + (under > 0 ? maxY.ToString("F1") : "-")
                    + "\nПоля: " + string.Join(", ", fields.ToArray());
            }
            catch (Exception ex) { railLog = "Ошибка поиска рельсов: " + ex.Message; PrintWarning(railLog); }
        }

        // Находится ли точка в метро: под сушей, ниже поверхности и не выше подземных рельсов + запас
        bool Under(Vector3 p)
        {
            ScanRails();
            if (float.IsNaN(metroY)) return false;
            float h = TerrainMeta.HeightMap.GetHeight(p);
            return h > 0f && p.y < h - 3f && p.y < metroY + 12f;
        }

        // Отладка: webmap.railinfo пересканирует рельсы и выводит сводку
        [ConsoleCommand("webmap.railinfo")]
        void CmdRailInfo(ConsoleSystem.Arg arg)
        {
            railsScanned = false;
            ScanRails();
            arg.ReplyWith(railLog + "\nЛиний метро отдано на карту: " + metro.Count);
        }

        // ---------- Deep Sea ----------
        // Объекты Deep Sea отслеживаются по событиям спавна (без периодического обхода всех сущностей — тот давал просадки до 700 мс)
        int[] dsRegion;                  // x0, z0, x1, z1 — мировые границы региона
        BaseEntity dsManager;            // DeepSeaManager (его bounds задают регион)
        bool dsBuilt;
        bool dsEvent;                    // ивент Deep Sea идёт: менеджер жив и в регионе есть его объекты
        bool dsAvail;                    // слой доступен на карте: ивент идёт или в регионе остался игрок
        int dsSide = -1;                 // сторона основной карты, где открыт вход: 0 север, 1 юг, 2 запад, 3 восток, -1 не определена
        List<object> dsPois = new List<object>();
        readonly Dictionary<BaseEntity, string> dsEnts = new Dictionary<BaseEntity, string>();
        readonly Dictionary<Type, bool> dsTypeCache = new Dictionary<Type, bool>();
        class DsCluster { public string c, n, p; public float sx, sz; public int k; }

        bool InDeepSea(Vector3 p)
        {
            var r = dsRegion;
            return r != null && p.x >= r[0] && p.x <= r[2] && p.z >= r[1] && p.z <= r[3];
        }

        bool IsDsType(Type t)
        {
            bool v;
            if (!dsTypeCache.TryGetValue(t, out v))
            {
                v = t.Name.IndexOf("DeepSea", StringComparison.OrdinalIgnoreCase) >= 0;
                dsTypeCache[t] = v;
            }
            return v;
        }

        static string DsCat(string s)
        {
            if (s.Contains("ghost")) return "ghost";
            if (s.Contains("floatingcity") || s.Contains("floating_city")) return "city";
            if (s.Contains("island")) return "island";
            if (s.Contains("portal")) return "portal";
            return null;
        }

        void TrackDs(BaseEntity c)
        {
            var t = c.GetType();
            bool dsType = IsDsType(t);
            if (dsType && t.Name == "DeepSeaManager") { dsManager = c; return; }
            if (t.Name.IndexOf("MapMarker", StringComparison.Ordinal) >= 0) return; // дубликаты меток острова и города
            string pf = c.PrefabName ?? "";
            if (!dsType && pf.IndexOf("deepsea", StringComparison.Ordinal) < 0 && pf.IndexOf("ghostship", StringComparison.Ordinal) < 0) return;
            string cat = DsCat((t.Name + " " + pf).ToLowerInvariant());
            if (cat != null) dsEnts[c] = cat;
        }

        static void AddCluster(Dictionary<string, DsCluster> d, string cat, string name, string prefab, Vector3 pos)
        {
            string key = cat + ":" + Mathf.FloorToInt(pos.x / 200f) + ":" + Mathf.FloorToInt(pos.z / 200f);
            DsCluster c;
            if (!d.TryGetValue(key, out c)) { c = new DsCluster { c = cat, n = name, p = prefab }; d[key] = c; }
            c.sx += pos.x; c.sz += pos.z; c.k++;
        }

        // Ищет в объекте поле/свойство типа Bounds (локальные границы; у DeepSeaManager это объём региона)
        static bool TryBounds(object o, out Bounds b)
        {
            b = new Bounds();
            for (var t = o.GetType(); t != null && t != typeof(object); t = t.BaseType)
            {
                foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                    if (f.FieldType == typeof(Bounds))
                    {
                        try { var v = (Bounds)f.GetValue(o); if (v.extents.x > 100f) { b = v; return true; } } catch { }
                    }
                foreach (var pr in t.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                    if (pr.PropertyType == typeof(Bounds) && pr.CanRead && pr.GetIndexParameters().Length == 0)
                    {
                        try { var w = (Bounds)pr.GetValue(o, null); if (w.extents.x > 100f) { b = w; return true; } } catch { }
                    }
            }
            return false;
        }

        int[] ComputeRegion()
        {
            if (dsManager == null || dsManager.IsDestroyed) return null;
            Bounds b;
            if (!TryBounds(dsManager, out b)) return null;
            var c = dsManager.transform.TransformPoint(b.center); // bounds локальные: переводим в мировые координаты
            return new int[] { (int)(c.x - b.extents.x), (int)(c.z - b.extents.z), (int)(c.x + b.extents.x), (int)(c.z + b.extents.z) };
        }

        // Раз в 10 сек: пересобираем регион и кластеры меток из уже отслеженных сущностей (их десятки, это дёшево)
        // Сторона основной карты, к которой относится точка у края (порталы входа стоят на ±3250 м): 0 север, 1 юг, 2 запад, 3 восток
        static int PortalSide(Vector3 p)
        {
            if (Mathf.Abs(p.z) >= Mathf.Abs(p.x)) return p.z > 0f ? 0 : 1;
            return p.x > 0f ? 3 : 2;
        }

        void RebuildDs()
        {
            try
            {
                var nr = ComputeRegion();
                if (nr != null) dsRegion = nr; // последний известный регион храним: после конца ивента по нему видно, остался ли кто-то внутри
                bool wasEvent = dsEvent, wasAvail = dsAvail;
                var clusters = new Dictionary<string, DsCluster>();
                var portals = new List<BaseEntity>();
                List<BaseEntity> dead = null;
                int content = 0;
                bool hasExit = false;
                Vector3 exitPos = Vector3.zero;
                foreach (var kv in dsEnts)
                {
                    var e = kv.Key;
                    if (e == null || e.IsDestroyed) { if (dead == null) dead = new List<BaseEntity>(); dead.Add(e); continue; }
                    if (kv.Value == "portal")
                    {
                        var pp = e.transform.position;
                        if (InDeepSea(pp)) { hasExit = true; exitPos = pp; }
                        portals.Add(e);
                        continue;
                    }
                    content++;
                    AddCluster(clusters, kv.Value, e.ShortPrefabName, e.PrefabName, e.transform.position);
                }
                if (dead != null) foreach (var x in dead) dsEnts.Remove(x);

                // Ивент идёт, пока жив менеджер и есть объекты внутри региона (острова, город, корабли или выходной портал)
                bool alive = dsManager != null && !dsManager.IsDestroyed;
                dsEvent = alive && dsRegion != null && (content > 0 || hasExit);

                // Сторона входа — противоположная той, у которой стоит выходной портал внутри Deep Sea
                dsSide = -1;
                if (dsEvent && hasExit)
                {
                    float cx = (dsRegion[0] + dsRegion[2]) / 2f, cz = (dsRegion[1] + dsRegion[3]) / 2f;
                    float dx = exitPos.x - cx, dz = exitPos.z - cz;
                    if (Mathf.Abs(dz) >= Mathf.Abs(dx)) dsSide = dz < 0f ? 0 : 1; // выход у южного края региона — вход на севере, и наоборот
                    else dsSide = dx > 0f ? 2 : 3;                                // выход у восточного края — вход на западе, и наоборот
                }

                if (dsEvent)
                {
                    foreach (var pe in portals)
                    {
                        var ppos = pe.transform.position;
                        if (!InDeepSea(ppos) && dsSide >= 0 && PortalSide(ppos) != dsSide) continue; // вход с другой стороны сейчас закрыт
                        AddCluster(clusters, "portal", pe.ShortPrefabName, pe.PrefabName, ppos);
                    }
                }
                else clusters.Clear(); // ивента нет — метки Deep Sea не показываем

                bool inside = false;
                if (dsRegion != null)
                    foreach (var pl in BasePlayer.activePlayerList)
                        if (InDeepSea(pl.transform.position)) { inside = true; break; }
                dsAvail = dsEvent || inside;

                if (dsEvent && !wasEvent) timer.Once(20f, StartDsScan);                      // ивент начался: даём объектам дозаспавниться и строим рельеф
                if (!dsAvail && wasAvail) { dsGrid = null; dhJpg = null; dsLandCells = 0; }  // ивента нет и внутри никого: освобождаем память

                var pois = new List<object>();
                foreach (var c in clusters.Values)
                {
                    if (pois.Count >= 400) break;
                    var pos = new Vector3(c.sx / c.k, 0f, c.sz / c.k);
                    pois.Add(new { c = c.c, n = c.n, p = c.p, x = (int)pos.x, z = (int)pos.z, k = c.k, d = InDeepSea(pos) ? (int?)1 : null });
                }
                dsPois = pois;
                dsBuilt = true;
            }
            catch (Exception ex) { PrintWarning("Deep Sea: " + ex.Message); }
        }

        // ---------- Рельеф Deep Sea ----------
        // Регион сканируется лучами сверху вниз порциями (без просадок сервера) и целиком отдаётся карте — без тумана войны.
        // Значение ячейки: 0..127 — вода (глубина дна), 128..255 — суша (высота)
        // Грубая сетка (быстрая, ~3 с) показывается сразу, пока строится подробная текстура (см. ниже, Dh*)
        const int DsRes = 256;          // сетка DsRes × DsRes
        const int DsRaysPerTick = 2500; // лучей за один шаг (шаг каждые 0,05 с)
        const int DsChunkRows = 256;    // строк в одном куске при передаче
        byte[] dsGrid;              // готовая сетка
        int[] dsGridRegion;         // регион, для которого она построена
        int dsGridVer;              // растёт при каждой новой сетке — по нему клиент понимает, что пора перезагрузить
        byte[] dsTmp;
        int[] dsTmpRegion;
        int dsScanPos;
        bool dsScanning;
        int dsLandCells;
        float dsMinY, dsMaxY;

        void StartDsScan()
        {
            if (dsScanning || !dsEvent) return; // вне ивента сканировать нечего
            if (dsRegion == null) RebuildDs();
            if (dsRegion == null) { timer.Once(10f, StartDsScan); return; } // менеджер ещё не найден — повторим позже
            dsTmpRegion = (int[])dsRegion.Clone();
            dsTmp = new byte[DsRes * DsRes];
            dsScanPos = 0;
            dsMinY = float.MaxValue; dsMaxY = float.MinValue;
            dsScanning = true;
            timer.Once(0.05f, DsScanStep);
        }

        void DsScanStep()
        {
            if (!dsEvent) { dsScanning = false; return; } // ивент закончился посреди скана — бросаем
            try
            {
                var r = dsTmpRegion;
                float w = r[2] - r[0], h = r[3] - r[1];
                int mask = LayerMask.GetMask("Terrain", "World", "Default");
                int end = Mathf.Min(dsScanPos + DsRaysPerTick, DsRes * DsRes);
                for (; dsScanPos < end; dsScanPos++)
                {
                    int i = dsScanPos % DsRes, j = dsScanPos / DsRes;
                    float x = r[0] + (i + 0.5f) * w / DsRes;
                    float z = r[3] - (j + 0.5f) * h / DsRes; // строка 0 — север (верх карты)
                    RaycastHit hit;
                    byte v;
                    if (Physics.Raycast(new Vector3(x, 400f, z), Vector3.down, out hit, 700f, mask, QueryTriggerInteraction.Ignore))
                    {
                        float y = hit.point.y;
                        if (y < dsMinY) dsMinY = y;
                        if (y > dsMaxY) dsMaxY = y;
                        if (y > 0.5f) v = (byte)(128 + Mathf.Clamp((int)(y / 2f), 0, 127));
                        else v = (byte)Mathf.Clamp((int)(-y / 2f), 0, 127);
                    }
                    else v = 127; // под лучом пусто — считаем самой глубокой водой
                    dsTmp[dsScanPos] = v;
                }
            }
            catch (Exception ex)
            {
                PrintWarning("Рельеф Deep Sea: " + ex.Message);
                dsScanning = false;
                return;
            }
            if (dsScanPos < DsRes * DsRes) { timer.Once(0.05f, DsScanStep); return; }
            dsGrid = dsTmp;
            dsGridRegion = dsTmpRegion;
            dsGridVer++;
            dsScanning = false;
            int land = 0;
            foreach (var b in dsGrid) if (b >= 128) land++;
            dsLandCells = land;
            StartDhScan(); // грубая сетка готова — строим подробную текстуру
        }

        // ---------- Подробная текстура Deep Sea (JPEG) ----------
        // Лучи сверху вниз с шагом ~2,6 м: высота и материал поверхности, затем свет и цвета как на карте игры.
        // Картинку кодирует сама игра (MapImageRenderer.EncodeToFile) и отдаёт кусками, как текстуру основной карты.
        const int DhRes = 1536;
        float[] dhH;                 // высота попадания луча (строка 0 — север)
        byte[] dhC;                  // класс поверхности: 0 трава, 1 песок, 2 скалы, 3 гравий, 4 земля, 5 снег, 6 постройки и объекты
        Color[] dhPx;
        int[] dhRegion;
        int dhPos, dhRow;
        bool dhScanning;
        byte[] dhJpg;
        int[] dhJpgRegion;
        int dhVer;
        string dhLog = "";

        void StartDhScan()
        {
            if (dhScanning || dsRegion == null || !dsEvent) return;
            dhRegion = (int[])dsRegion.Clone();
            dhH = new float[DhRes * DhRes];
            dhC = new byte[DhRes * DhRes];
            dhPos = 0; dhRow = 0; dhPx = null;
            dhScanning = true;
            timer.Once(0.05f, DhScanStep);
        }

        static byte MatClass(Collider c, int terrLayer)
        {
            if (c == null) return 0;
            string n = "";
            try { var m = c.sharedMaterial; if (m != null) n = m.name.ToLowerInvariant(); } catch { }
            if (n.Contains("sand")) return 1;
            if (n.Contains("rock") || n.Contains("stone") || n.Contains("cliff")) return 2;
            if (n.Contains("gravel")) return 3;
            if (n.Contains("dirt")) return 4;
            if (n.Contains("snow")) return 5;
            if (n.Contains("grass") || n.Contains("forest")) return 0;
            return c.gameObject.layer == terrLayer ? (byte)0 : (byte)6;
        }

        void DhScanStep()
        {
            if (!dsEvent) { dhH = null; dhC = null; dhScanning = false; return; } // ивент закончился — бросаем
            try
            {
                var r = dhRegion;
                float w = r[2] - r[0], h = r[3] - r[1];
                int mask = LayerMask.GetMask("Terrain", "World", "Default");
                int terr = LayerMask.NameToLayer("Terrain");
                int end = Mathf.Min(dhPos + DsRaysPerTick, DhRes * DhRes);
                for (; dhPos < end; dhPos++)
                {
                    int i = dhPos % DhRes, j = dhPos / DhRes;
                    float x = r[0] + (i + 0.5f) * w / DhRes;
                    float z = r[3] - (j + 0.5f) * h / DhRes; // строка 0 — север
                    RaycastHit hit;
                    float y = -60f; byte cls = 0;            // нет попадания — глубокая вода
                    if (Physics.Raycast(new Vector3(x, 400f, z), Vector3.down, out hit, 700f, mask, QueryTriggerInteraction.Ignore))
                    {
                        y = hit.point.y;
                        cls = MatClass(hit.collider, terr);
                    }
                    dhH[dhPos] = y;
                    dhC[dhPos] = cls;
                }
            }
            catch (Exception ex)
            {
                dhLog = "Ошибка скана: " + ex.Message; PrintWarning("Текстура Deep Sea: " + ex.Message);
                dhScanning = false; return;
            }
            if (dhPos < DhRes * DhRes) { timer.Once(0.05f, DhScanStep); return; }
            dhPx = new Color[DhRes * DhRes];
            dhRow = 0;
            timer.Once(0.05f, DhColorStep);
        }

        static float Lh(float y) { return y > 0.5f ? y : 0f; } // для расчёта склонов вода считается нулевой высотой

        static void Mix3(float t, float a0, float a1, float a2, float b0, float b1, float b2, out float r, out float g, out float b)
        {
            r = Mathf.Lerp(a0, b0, t); g = Mathf.Lerp(a1, b1, t); b = Mathf.Lerp(a2, b2, t);
        }

        // Раскраска порциями по 64 строки (без просадок сервера), в конце — кодирование в JPEG
        void DhColorStep()
        {
            if (!dsEvent) { dhPx = null; dhH = null; dhC = null; dhScanning = false; return; } // ивент закончился — бросаем
            try
            {
                int N = DhRes;
                var r = dhRegion;
                float cx = (r[2] - r[0]) / (float)N, cz = (r[3] - r[1]) / (float)N; // размер ячейки, м
                Vector3 sun = new Vector3(-0.55f, 0.75f, 0.45f).normalized;        // свет с северо-запада сверху
                int endRow = Mathf.Min(dhRow + 64, N);
                for (int j = dhRow; j < endRow; j++)   // j = 0 — южный край (порядок строк как у текстур Unity)
                {
                    int sj = N - 1 - j;                // та же строка в сетке сканирования
                    for (int i = 0; i < N; i++)
                    {
                        int k = sj * N + i;
                        float y = dhH[k];
                        float rr, gg, bb;
                        if (y <= 0.5f)
                        {
                            rr = 64f; gg = 162f; bb = 184f; // вода одного цвета везде, без тёмной глубины и светлых ореолов у островов
                        }
                        else
                        {
                            int i0 = Mathf.Max(i - 1, 0), i1 = Mathf.Min(i + 1, N - 1);
                            int s0 = Mathf.Max(sj - 1, 0), s1 = Mathf.Min(sj + 1, N - 1); // s0 севернее, s1 южнее
                            float dhx = (Lh(dhH[sj * N + i1]) - Lh(dhH[sj * N + i0])) / ((i1 - i0) * cx);
                            float dhz = (Lh(dhH[s0 * N + i]) - Lh(dhH[s1 * N + i])) / ((s1 - s0) * cz);
                            var nrm = new Vector3(-dhx, 1f, -dhz).normalized;
                            float shade = Mathf.Clamp(1f + (Vector3.Dot(nrm, sun) - sun.y) * 1.6f, 0.5f, 1.5f);
                            switch (dhC[k])
                            {
                                case 1: rr = 222f; gg = 205f; bb = 140f; break;                    // песок
                                case 2: rr = 128f; gg = 124f; bb = 114f; break;                    // скалы
                                case 3: rr = 150f; gg = 140f; bb = 125f; break;                    // гравий
                                case 4: rr = 130f; gg = 105f; bb = 75f; break;                     // земля
                                case 5: rr = 235f; gg = 240f; bb = 245f; break;                    // снег
                                case 6: rr = 118f; gg = 98f; bb = 78f; break;                      // постройки и объекты
                                default: Mix3(Mathf.Clamp01((y - 1.5f) / 2.5f), 222f, 205f, 140f, 96f, 138f, 62f, out rr, out gg, out bb); break; // пляж → трава
                            }
                            float k2 = shade * (1f + Mathf.Min(y, 40f) * 0.004f);
                            rr *= k2; gg *= k2; bb *= k2;
                        }
                        dhPx[j * N + i] = new Color(Mathf.Clamp01(rr / 255f), Mathf.Clamp01(gg / 255f), Mathf.Clamp01(bb / 255f), 1f);
                    }
                }
                dhRow = endRow;
                if (dhRow < N) { timer.Once(0.05f, DhColorStep); return; }

                var t = typeof(BasePlayer).Assembly.GetTypes().First(x => x.Name == "MapImageRenderer");
                var m = t.GetMethods(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic).First(x => x.Name == "EncodeToFile");
                var jpg = (byte[])m.Invoke(null, new object[] { N, N, dhPx, true });
                if (jpg != null && jpg.Length > 0)
                {
                    dhJpg = jpg; dhJpgRegion = dhRegion; dhVer++;
                    dhLog = "JPEG " + jpg.Length + " байт, версия " + dhVer;
                }
                else dhLog = "EncodeToFile вернул пустой результат";
            }
            catch (Exception ex) { dhLog = "Ошибка раскраски: " + ex.Message; PrintWarning("Текстура Deep Sea: " + ex.Message); }
            dhPx = null; dhH = null; dhC = null;
            dhScanning = false;
        }

        [ConsoleCommand("webmap.deepjpg")]
        void CmdDeepJpg(ConsoleSystem.Arg arg) { arg.ReplyWith(DeepJpgJson(arg.GetInt(0))); }

        string DeepJpgJson(int i)
        {
            if (dhJpg == null) return "{\"ready\":false}";
            int n = (dhJpg.Length + Chunk - 1) / Chunk;
            if (i < 0 || i >= n) return "{\"ready\":false}";
            return JsonConvert.SerializeObject(new
            {
                ready = true, v = dhVer, i, n, r = dhJpgRegion,
                d = Convert.ToBase64String(dhJpg, i * Chunk, Math.Min(Chunk, dhJpg.Length - i * Chunk))
            });
        }

        [ConsoleCommand("webmap.deepimage")]
        void CmdDeepImage(ConsoleSystem.Arg arg) { arg.ReplyWith(DeepImageJson(arg.GetInt(0))); }

        string DeepImageJson(int i)
        {
            if (dsGrid == null) { StartDsScan(); return "{\"ready\":false}"; }
            // сетка уходит кусками по DsChunkRows строк: webmap.deepimage 0, 1, 2 ...
            int chunks = DsRes / DsChunkRows;
            if (i < 0 || i >= chunks) return "{\"ready\":false}";
            int size = DsChunkRows * DsRes;
            return JsonConvert.SerializeObject(new { ready = true, v = dsGridVer, n = DsRes, r = dsGridRegion, i, c = chunks, t = Convert.ToBase64String(dsGrid, i * size, size) });
        }

        // webmap.deepsearescan — запустить пересканирование рельефа Deep Sea вручную
        [ConsoleCommand("webmap.deepsearescan")]
        void CmdDeepRescan(ConsoleSystem.Arg arg)
        {
            if (!dsEvent) { arg.ReplyWith("Ивент Deep Sea сейчас не идёт — сканировать нечего"); return; }
            if (dsScanning || dhScanning) { arg.ReplyWith("Сканирование уже идёт: грубое " + dsScanPos + " / " + (DsRes * DsRes) + ", подробное " + dhPos + " / " + (DhRes * DhRes) + ", раскраска " + dhRow + " / " + DhRes); return; }
            StartDsScan();
            arg.ReplyWith("Сканирование рельефа Deep Sea запущено");
        }

        static bool MapWord(string s)
        {
            if (s == null) return false;
            string[] w = { "map", "render", "image", "texture", "fog", "reveal", "explor", "terrain" };
            foreach (var x in w) if (s.IndexOf(x, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return false;
        }

        static string Sig(MethodBase m)
        {
            var sb = new System.Text.StringBuilder();
            var mi = m as MethodInfo;
            sb.Append(m.IsStatic ? "static " : "").Append(mi != null ? mi.ReturnType.Name : "ctor").Append(' ').Append(m.Name).Append('(');
            var ps = m.GetParameters();
            for (int i = 0; i < ps.Length; i++)
            {
                var p = ps[i];
                if (i > 0) sb.Append(", ");
                var pt = p.ParameterType;
                if (pt.IsByRef) { sb.Append(p.IsOut ? "out " : "ref "); pt = pt.GetElementType(); }
                sb.Append(pt.Name).Append(' ').Append(p.Name);
                try { if (p.HasDefaultValue) sb.Append('=').Append(p.DefaultValue ?? "null"); } catch { }
            }
            return sb.Append(')').ToString();
        }

        // Отладка: webmap.deepmapinfo ищет в игре средства отрисовки карты (для текстуры Deep Sea «как в Rust+»)
        [ConsoleCommand("webmap.deepmapinfo")]
        void CmdDeepMapInfo(ConsoleSystem.Arg arg)
        {
            var sb = new System.Text.StringBuilder();
            var fl = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;
            try
            {
                Type[] types;
                try { types = typeof(BasePlayer).Assembly.GetTypes(); }
                catch (ReflectionTypeLoadException rex) { types = rex.Types.Where(x => x != null).ToArray(); }
                sb.AppendLine("== Классы отрисовки карты ==");
                foreach (var t in types)
                {
                    string n = t.Name;
                    if (n.IndexOf("MapImage", StringComparison.OrdinalIgnoreCase) < 0 && n.IndexOf("MapRender", StringComparison.OrdinalIgnoreCase) < 0 && n.IndexOf("MapTexture", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    sb.AppendLine(t.FullName);
                    foreach (var m in t.GetMethods(fl)) sb.AppendLine("  " + Sig(m));
                    foreach (var f in t.GetFields(fl)) sb.AppendLine("  field " + f.FieldType.Name + " " + f.Name);
                }
                sb.AppendLine("== Классы Deep Sea (только про карту, текстуры, туман) ==");
                foreach (var t in types)
                {
                    if (t.Name.IndexOf("DeepSea", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    var lines = new List<string>();
                    foreach (var m in t.GetMethods(fl)) if (MapWord(m.Name) || MapWord(m.ReturnType.Name)) lines.Add("  " + Sig(m));
                    foreach (var f in t.GetFields(fl)) if (MapWord(f.Name) || MapWord(f.FieldType.Name)) lines.Add("  field " + f.FieldType.Name + " " + f.Name);
                    foreach (var pr in t.GetProperties(fl)) if (MapWord(pr.Name) || MapWord(pr.PropertyType.Name)) lines.Add("  prop " + pr.PropertyType.Name + " " + pr.Name);
                    if (lines.Count > 0) { sb.AppendLine(t.FullName); foreach (var ln in lines) sb.AppendLine(ln); }
                }
            }
            catch (Exception ex) { sb.AppendLine("Ошибка: " + ex.Message); }
            string res = sb.ToString();
            if (res.Length > 30000) res = res.Substring(0, 30000) + "\n... (обрезано)";
            arg.ReplyWith(res);
        }

        // ---------- Таймер ивента Deep Sea ----------
        // Имя поля с временем окончания в игре заранее неизвестно, поэтому ищем его по имени и типу среди полей DeepSeaManager.
        // Подходят: TimeUntil (неявное приведение к float), DateTime, числа (осталось секунд / абсолютное Time.time / unix-время).
        static readonly Regex TlOk = new Regex(@"(^|_)[eE]nd|End([A-Z_]|$)|Remain|Left|Until|Expir|Clos");
        static readonly Regex TlBad = new Regex(@"(?i)next|start|begin|open|spawn|cooldown|interval|frequency|since");
        string dsTimerSrc = "";

        static double? ToRemaining(object v, string name)
        {
            if (v == null) return null;
            bool rel = Regex.IsMatch(name, "(?i)remain|left|until");
            double d;
            if (v is float) d = (float)v;
            else if (v is double) d = (double)v;
            else if (v is int) d = (int)v;
            else if (v is long) d = (long)v;
            else if (v is DateTime)
            {
                var dt = (DateTime)v;
                return ((dt.Kind == DateTimeKind.Utc ? dt : dt.ToUniversalTime()) - DateTime.UtcNow).TotalSeconds;
            }
            else
            {
                var t = v.GetType();
                if (!t.IsValueType || t.IsPrimitive || t.IsEnum) return null;
                foreach (var m in t.GetMethods(BindingFlags.Public | BindingFlags.Static))
                    if (m.Name == "op_Implicit" && m.ReturnType == typeof(float) && m.GetParameters().Length == 1 && m.GetParameters()[0].ParameterType == t)
                    {
                        try { return (double)(float)m.Invoke(null, new object[] { v }); } catch { }
                    }
                return null;
            }
            if (double.IsNaN(d) || double.IsInfinity(d)) return null;
            if (rel) return d;                                                                   // уже «осталось секунд»
            if (d > 1e9) return d - (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds; // unix-время
            double now = Time.time;
            if (d >= now - 5 && d < now + 7 * 86400) return d - now;                              // абсолютное серверное время
            return null;
        }

        int? DsRemaining()
        {
            dsTimerSrc = "";
            if (dsManager == null || dsManager.IsDestroyed) return null;
            // Известный источник: время до вайпа Deep Sea (= конец ивента). Серверное значение лежит в синхронизируемом поле __sync_TimeToWipe (секунды)
            try
            {
                for (var mt = dsManager.GetType(); mt != null && mt.Name != "BaseEntity" && mt != typeof(object); mt = mt.BaseType)
                    foreach (var nm in new[] { "__sync_TimeToWipe", "<TimeToWipe>k__BackingField" })
                    {
                        var f = mt.GetField(nm, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly);
                        if (f == null) continue;
                        double v = Convert.ToDouble(f.GetValue(dsManager));
                        if (v > 0 && v < 7 * 86400) { dsTimerSrc = mt.Name + "." + nm; return (int)v; }
                    }
            }
            catch { }
            double best = 0; int bestScore = 0; string bestName = "";
            try
            {
                for (var mt = dsManager.GetType(); mt != null && mt.Name != "BaseEntity" && mt != typeof(object); mt = mt.BaseType)
                    foreach (var f in mt.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                    {
                        if (!TlOk.IsMatch(f.Name) || TlBad.IsMatch(f.Name)) continue;
                        double? rem;
                        try { rem = ToRemaining(f.GetValue(dsManager), f.Name); } catch { continue; }
                        if (rem == null || rem < 0 || rem > 7 * 86400) continue;
                        int sc = Regex.IsMatch(f.Name, "(?i)end") ? 2 : 1;
                        if (sc > bestScore || (sc == bestScore && rem.Value < best)) { bestScore = sc; best = rem.Value; bestName = mt.Name + "." + f.Name; }
                    }
            }
            catch { }
            if (bestScore == 0) return null;
            dsTimerSrc = bestName;
            return (int)best;
        }

        // Отладка: webmap.deepseainfo выводит регион и список отслеженных объектов
        [ConsoleCommand("webmap.deepseainfo")]
        void CmdDeepSeaInfo(ConsoleSystem.Arg arg)
        {
            RebuildDs();
            var sb = new System.Text.StringBuilder();
            sb.AppendLine("Регион Deep Sea: " + (dsRegion == null ? "не определён (DeepSeaManager не найден или нет Bounds)" : dsRegion[0] + "," + dsRegion[1] + " .. " + dsRegion[2] + "," + dsRegion[3]));
            if (dsManager != null) { var mp = dsManager.transform.position; sb.AppendLine("DeepSeaManager: " + (int)mp.x + "," + (int)mp.y + "," + (int)mp.z); }
            sb.AppendLine("Рельеф: версия " + dsGridVer + ", " + (dsScanning ? "сканирование " + dsScanPos + " / " + (DsRes * DsRes) : "не сканируется") + ", ячеек суши: " + dsLandCells + " из " + (DsRes * DsRes)
                + (dsMinY <= dsMaxY ? ", высота попаданий лучей: " + dsMinY.ToString("F1") + " .. " + dsMaxY.ToString("F1") : ""));
            sb.AppendLine("Ивент: " + (dsEvent ? "идёт" : "нет") + ", слой доступен: " + (dsAvail ? "да" : "нет") + ", сторона входа: "
                + (dsSide == 0 ? "север" : dsSide == 1 ? "юг" : dsSide == 2 ? "запад" : dsSide == 3 ? "восток" : "не определена (нет выходного портала)"));
            if (dsManager != null)
            {
                var mvals = new List<string>();
                for (var mt = dsManager.GetType(); mt != null && mt.Name != "BaseEntity" && mt != typeof(object); mt = mt.BaseType)
                    foreach (var mf in mt.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                        if (mf.FieldType.IsPrimitive || mf.FieldType.IsEnum || mf.FieldType == typeof(string) || mf.FieldType == typeof(Vector3))
                            try { mvals.Add(mt.Name + "." + mf.Name + "=" + mf.GetValue(dsManager)); } catch { }
                sb.AppendLine("Поля DeepSeaManager: " + string.Join("; ", mvals.ToArray()));
                var tl = DsRemaining();
                sb.AppendLine("Таймер ивента: " + (tl == null ? "не найден" : "осталось " + tl + " с (поле " + dsTimerSrc + ")"));
                var cand = new List<string>();
                for (var mt = dsManager.GetType(); mt != null && mt.Name != "BaseEntity" && mt != typeof(object); mt = mt.BaseType)
                    foreach (var mf in mt.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                        if (mf.FieldType == typeof(DateTime) || (mf.FieldType.IsValueType && !mf.FieldType.IsPrimitive && !mf.FieldType.IsEnum && mf.FieldType != typeof(Vector3)) || TlOk.IsMatch(mf.Name))
                            try { var rv = ToRemaining(mf.GetValue(dsManager), mf.Name); cand.Add(mf.Name + ":" + mf.FieldType.Name + "=" + (rv == null ? "?" : rv.Value.ToString("F1"))); } catch { }
                sb.AppendLine("Поля-кандидаты таймера: " + string.Join("; ", cand.ToArray()));
            }
            sb.AppendLine("Подробная текстура: " + (dhScanning ? "строится (скан " + dhPos + " / " + (DhRes * DhRes) + ", раскраска " + dhRow + " / " + DhRes + ")" : "не строится") + ", " + (dhLog == "" ? "ещё не было" : dhLog));
            sb.AppendLine("Отслеженных объектов: " + dsEnts.Count + ", меток (кластеров): " + dsPois.Count);
            foreach (var g in dsEnts.GroupBy(kv => kv.Value)) sb.AppendLine("  " + g.Key + ": " + g.Count());
            int n = 0;
            foreach (var kv in dsEnts)
            {
                if (n++ >= 40) break;
                var e = kv.Key; if (e == null || e.IsDestroyed) continue;
                var ep = e.transform.position;
                sb.AppendLine("  " + kv.Value + " | " + e.GetType().Name + " | " + e.PrefabName + " | " + (int)ep.x + "," + (int)ep.z);
            }
            arg.ReplyWith(sb.ToString());
        }

        void OnServerInitialized()
        {
            foreach (var e in BaseNetworkable.serverEntities) Track(e as BaseNetworkable);
            timer.Every(3f, SampleTrails);
            RebuildDs();
            timer.Every(10f, RebuildDs);
            timer.Once(15f, StartDsScan);
            StartPub();
            timer.Every(1800f, StartDsScan); // раз в 30 минут обновляем рельеф (дрейфующие объекты не должны навсегда остаться «сушей»)
        }

        // Раз в 3 сек: след вертолётов и корабля, маршрут самолёта (независимо от подключения карты)
        void SampleTrails()
        {
            float now = Time.realtimeSinceStartup;
            foreach (var kv in kinds)
            {
                string k = kv.Value;
                if (k != "heli" && k != "ch47" && k != "ship" && k != "plane") continue;
                var n = kv.Key; if (n == null || n.IsDestroyed) continue;
                Rec r;
                if (!recs.TryGetValue(n, out r))
                {
                    r = new Rec { kind = k }; recs[n] = r;
                    if (k == "ship") { var ex = ExtraPaths(n, spCount); if (ex.Count > 0) r.ex = ex; }
                }
                if (k == "plane")
                {
                    if (r.s == null || r.dp == null) { r.s = Fld(n, "startPos"); r.e = Fld(n, "endPos"); r.dp = Fld(n, "dropPosition"); }
                    continue;
                }
                var p = n.transform.position; int c = r.p.Count;
                if (c >= 2) { float dx = p.x - r.p[c - 2], dz = p.z - r.p[c - 1]; if (dx * dx + dz * dz < 625f) continue; }
                r.p.Add((int)p.x); r.p.Add((int)p.z); r.t.Add(now);
            }
        }

        List<object> Paths()
        {
            float now = Time.realtimeSinceStartup;
            foreach (var d in recs.Where(kv => kv.Value.dead >= 0 && now - kv.Value.dead > Ttl).Select(kv => kv.Key).ToList()) recs.Remove(d);
            var res = new List<object>();
            foreach (var r in recs.Values)
            {
                while (r.t.Count > 0 && now - r.t[0] > Ttl) { r.t.RemoveAt(0); r.p.RemoveRange(0, 2); }
                res.Add(new { k = r.kind, p = r.p.ToArray(), s = r.s, e = r.e, dp = r.dp, x = r.ex });
            }
            return res;
        }

        // Все списки/массивы Vector3 внутри объекта (для поиска заходов корабля в порт)
        static List<int[]> ExtraPaths(object o, int skipCount)
        {
            var res = new List<int[]>();
            for (var t = o.GetType(); t != null && t != typeof(object); t = t.BaseType)
                foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                {
                    try
                    {
                        var v = f.GetValue(o); IEnumerable<Vector3> pts = v as List<Vector3>;
                        if (pts == null) pts = v as Vector3[];
                        if (pts == null) continue;
                        var a = pts.SelectMany(q => new[] { (int)q.x, (int)q.z }).ToArray();
                        if (a.Length >= 4 && a.Length != skipCount) res.Add(a);
                    }
                    catch { }
                }
            return res;
        }

        // Отладка: RCON-команда webmap.shipinfo выводит поля грузового корабля
        [ConsoleCommand("webmap.shipinfo")]
        void CmdShipInfo(ConsoleSystem.Arg arg)
        {
            var ship = kinds.FirstOrDefault(k => k.Value == "ship").Key;
            if (ship == null) { arg.ReplyWith("корабля сейчас нет"); return; }
            var sb = new System.Text.StringBuilder();
            for (var t = ship.GetType(); t != null && t != typeof(object); t = t.BaseType)
                foreach (var f in t.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly))
                {
                    string val; try { var v = f.GetValue(ship); val = v == null ? "null" : v is System.Collections.ICollection ? "count " + ((System.Collections.ICollection)v).Count : v.ToString(); } catch { val = "?"; }
                    sb.AppendLine(t.Name + "." + f.Name + " : " + f.FieldType.Name + " = " + val);
                }
            arg.ReplyWith(sb.ToString());
        }

        void OnEntitySpawned(BaseNetworkable e) => Track(e);

        void OnEntityKill(BaseNetworkable e)
        {
            var c = e as BaseEntity;
            if (c != null) { dsEnts.Remove(c); if (c == dsManager) dsManager = null; kinds.Remove(c); Rec r; if (recs.TryGetValue(c, out r)) r.dead = Time.realtimeSinceStartup; }
        }

        void Track(BaseNetworkable e)
        {
            var c = e as BaseEntity;
            if (c == null) return;
            var k = Kind(c);
            if (k != null) kinds[c] = k;
            TrackDs(c);
        }

        // Вход в портал ивента: assets/prefabs/missions/portal/halloweenportalentry.prefab (и такой же рождественский).
        // Выход (…portalexit) и оформление (…portalart) лежат внутри подземелья — на карту не выводим.
        static bool IsEventPortal(BaseEntity e)
        {
            var n = e.ShortPrefabName;
            return n == "halloweenportalentry" || n == "xmasportalentry";
        }

        // Отладка: webmap.portalinfo — все сущности с «portal» в имени префаба (кроме Deep Sea) и их координаты
        [ConsoleCommand("webmap.portalinfo")]
        void CmdPortalInfo(ConsoleSystem.Arg arg)
        {
            var sb = new System.Text.StringBuilder();
            int n = 0;
            foreach (var o in BaseNetworkable.serverEntities)
            {
                var e = o as BaseEntity;
                if (e == null || e.PrefabName == null) continue;
                if (e.PrefabName.IndexOf("portal", StringComparison.OrdinalIgnoreCase) < 0 || e.PrefabName.IndexOf("deepsea", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                var p = e.transform.position;
                sb.AppendLine(e.ShortPrefabName + " [" + e.GetType().Name + "] x " + (int)p.x + " z " + (int)p.z + (IsEventPortal(e) ? "  <- на карте" : ""));
                n++;
            }
            arg.ReplyWith(n == 0 ? "Порталов не найдено" : "Найдено: " + n + "\n" + sb);
        }

        static readonly HashSet<string> AnimalNames = new HashSet<string> { "wolf", "wolf2", "panther", "tiger", "crocodile", "snake", "simpleshark", "shark" };

        static bool Has(BaseEntity e, string name)
        {
            for (var t = e.GetType(); t != null; t = t.BaseType) if (t.Name == name) return true;
            return false;
        }

        // Лошадь: в разных версиях игры это RidableHorse (наследник BaseRidableAnimal) или новый RidableHorse2, который уже не обязан быть наследником
        // BaseRidableAnimal. Поэтому смотрим и по цепочке классов, и по имени префаба (testridablehorse, ridablehorse2).
        static bool IsHorse(BaseEntity e)
        {
            if (Has(e, "BaseRidableAnimal")) return true;
            for (var t = e.GetType(); t != null; t = t.BaseType) if (t.Name.StartsWith("RidableHorse", StringComparison.Ordinal)) return true;
            var n = e.ShortPrefabName;
            return n != null && n.IndexOf("ridablehorse", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        // Диагностика: webmap.horseinfo — все объекты, похожие на лошадей, с цепочкой классов и тем, как их определяет карта
        [ConsoleCommand("webmap.horseinfo")]
        void CmdHorseInfo(ConsoleSystem.Arg arg)
        {
            var sb = new System.Text.StringBuilder();
            int n = 0;
            foreach (var o in BaseNetworkable.serverEntities)
            {
                var e = o as BaseEntity; if (e == null) continue;
                var name = e.ShortPrefabName ?? "";
                if (name.IndexOf("horse", StringComparison.OrdinalIgnoreCase) < 0 && name.IndexOf("ridable", StringComparison.OrdinalIgnoreCase) < 0 && !Has(e, "BaseRidableAnimal")) continue;
                var chain = new List<string>(); for (var t = e.GetType(); t != null && t != typeof(object); t = t.BaseType) chain.Add(t.Name);
                string k; kinds.TryGetValue(e, out k);
                var p = e.transform.position;
                sb.AppendLine(name + " | " + string.Join(" > ", chain.ToArray()) + " | Kind=" + (Kind(e) ?? "null") + " | tracked=" + (k ?? "нет") + " | " + (int)p.x + "," + (int)p.z);
                n++;
            }
            arg.ReplyWith(n == 0 ? "Объектов, похожих на лошадей, на сервере нет" : "Найдено: " + n + "\n" + sb);
        }

        static string Kind(BaseEntity e)
        {
            // только патрульный: миникоптеры, Корова и ударный вертолёт — тоже наследники BaseHelicopter
            if (e.ShortPrefabName == "patrolhelicopter" || Has(e, "PatrolHelicopter")) return "heli";
            if (e is CH47HelicopterAIController) return "ch47";
            if (e is BradleyAPC) return "bradley";
            if (e is CargoPlane) return "plane";
            if (e is SupplyDrop) return "drop";
            if (e is CargoShip) return "ship";
            if (Has(e, "HackableLockedCrate")) return "crate";   // ящик с вскрытием (падает на RT)
            if (Has(e, "TravellingVendor")) return "vendor";     // странствующий торговец
            if (Has(e, "TrainEngine")) return "train";
            if (Has(e, "BaseTrain") || Has(e, "TrainCar")) return "wagon";
            if (IsHorse(e)) return "a";
            if (Has(e, "ModularCar") || Has(e, "BasicCar") || Has(e, "Bike") || Has(e, "Snowmobile") || Has(e, "GroundVehicle")) return "car";
            if (Has(e, "MiniCopter") || Has(e, "BaseHelicopter") || Has(e, "AttackHelicopter") || Has(e, "HotAirBalloon")) return "air";
            if (Has(e, "BaseBoat") || Has(e, "Kayak") || Has(e, "BaseSubmarine")) return "boat";
            if (e is BaseVehicle && e.ShortPrefabName.IndexOf("boat", StringComparison.OrdinalIgnoreCase) >= 0) return "boat";
            // порталы ивентов (Хэллоуин, Рождество): вход стоит в случайном месте карты и ведёт в подземелье
            if (IsEventPortal(e)) return "eportal";
            if (e is BaseNpc) return "a";
            if (e is NPCPlayer) return "h";
            // новые животные (волк, тигр, пантера, крокодил, змея, акула) могут не быть BaseNpc — определяем по префабу
            if (AnimalNames.Contains(e.ShortPrefabName) || (e is BaseCombatEntity && e.PrefabName != null && e.PrefabName.Contains("rust.ai/agents/"))) return "a";
            return null;
        }

        static int[] Fld(object o, string f)
        {
            try
            {
                var fi = o.GetType().GetField(f, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
                if (fi == null) return null;
                var v = (Vector3)fi.GetValue(o);
                return new[] { (int)v.x, (int)v.z };
            }
            catch { return null; }
        }

        // Внутриигровая текстура карты (тот же рендер, что для Rust+), через reflection — сигнатура зависит от версии игры
        bool Render()
        {
            if (RenderWith(ImageScale)) return true;
            if (ImageScale > 0.5f) { PrintWarning("Рендер карты в повышенном качестве не удался, пробую обычный"); return RenderWith(-1f); }
            return false;
        }

        bool RenderWith(float scale)
        {
            try
            {
                var t = typeof(BasePlayer).Assembly.GetTypes().First(x => x.Name == "MapImageRenderer");
                var m = t.GetMethods().First(x => x.Name == "Render" && x.IsStatic);
                var ps = m.GetParameters();
                var args = new object[ps.Length];
                imgScale = 0.5f;
                for (int k = 0; k < ps.Length; k++)
                {
                    var pt = ps[k].ParameterType; if (pt.IsByRef) pt = pt.GetElementType();
                    args[k] = ps[k].HasDefaultValue ? ps[k].DefaultValue : (pt.IsValueType ? Activator.CreateInstance(pt) : null);
                    if (pt == typeof(float) && ps[k].HasDefaultValue)
                    {
                        if (scale > 0f && string.Equals(ps[k].Name, "scale", StringComparison.OrdinalIgnoreCase)) args[k] = scale;
                        imgScale = (float)args[k];
                    }
                }
                img = (byte[])m.Invoke(null, args);
                for (int k = 0; k < ps.Length; k++)
                    if (ps[k].IsOut && ps[k].ParameterType.GetElementType() == typeof(int)) { imgW = (int)args[k]; break; }
                return img != null && imgW > 0;
            }
            catch (Exception ex) { renderErr = ex.GetType().Name + ": " + (ex.InnerException != null ? ex.InnerException.Message : ex.Message); PrintWarning("Рендер карты не удался: " + renderErr); img = null; return false; }
        }

        [ConsoleCommand("webmap.image")]
        void CmdImage(ConsoleSystem.Arg arg) { arg.ReplyWith(ImageJson(arg.GetInt(0), arg.HasArgs(2), arg.GetFloat(1, -1f))); }

        string ImageJson(int i, bool hasScale, float sc)
        {
            // второй аргумент — масштаб текстуры (клиент просит меньший, если с большим не получилось)
            if (i == 0 && hasScale)
            {
                if (sc > 0f && (img == null || Math.Abs(imgScale - sc) > 0.01f) && !RenderWith(sc)) return JsonConvert.SerializeObject(new { err = "рендер не удался: " + renderErr });
            }
            if (img == null && !Render()) return JsonConvert.SerializeObject(new { err = "рендер не удался: " + renderErr });
            int n = (img.Length + Chunk - 1) / Chunk;
            if (i < 0 || i >= n) return JsonConvert.SerializeObject(new { err = "нет такого куска текстуры" });
            return JsonConvert.SerializeObject(new
            {
                i, n,
                kb = img.Length / 1024, px = imgW, sc = imgScale, // для диагностики на карте
                e = (int)(imgW / imgScale), // ширина картинки в метрах (мир + океанский отступ)
                d = Convert.ToBase64String(img, i * Chunk, Math.Min(Chunk, img.Length - i * Chunk))
            });
        }

        static List<int[]> Lines(List<PathList> list, int step)
        {
            var res = new List<int[]>();
            foreach (var pl in list)
            {
                var pts = pl.Path.Points;
                var a = new List<int>();
                for (int i = 0; i < pts.Length; i += step) { a.Add((int)pts[i].x); a.Add((int)pts[i].z); }
                var last = pts[pts.Length - 1];
                a.Add((int)last.x); a.Add((int)last.z);
                res.Add(a.ToArray());
            }
            return res;
        }

        // Монументы с подземной основной частью, но выходами на поверхность: у них центр лежит под землёй, и «Under» ошибочно уводил их в слой метро
        static bool SurfaceMon(string prefab)
        {
            return prefab != null && prefab.IndexOf("military_tunnel", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        // Отладка: webmap.moninfo [часть имени] — монументы с координатами, высотой земли и признаками (по умолчанию «tunnel»)
        [ConsoleCommand("webmap.moninfo")]
        void CmdMonInfo(ConsoleSystem.Arg arg)
        {
            string q = arg.HasArgs() ? arg.GetString(0) : "tunnel";
            var sb = new System.Text.StringBuilder();
            foreach (var m in TerrainMeta.Path.Monuments)
            {
                if (m.name == null || m.name.IndexOf(q, StringComparison.OrdinalIgnoreCase) < 0) continue;
                var p = m.transform.position;
                sb.AppendLine(m.name + " | " + (m.displayPhrase != null ? m.displayPhrase.english : "") + " | x " + (int)p.x + " y " + (int)p.y + " z " + (int)p.z
                    + " | земля " + (int)TerrainMeta.HeightMap.GetHeight(p) + " | показ на карте " + m.shouldDisplayOnMap + " | под землёй " + Under(p) + " | Deep Sea " + InDeepSea(p));
            }
            arg.ReplyWith(sb.Length == 0 ? "ничего не найдено по «" + q + "»" : sb.ToString());
        }

        [ConsoleCommand("webmap.static")]
        void CmdStatic(ConsoleSystem.Arg arg) { arg.ReplyWith(StaticJson(false)); }

        string StaticJson(bool pub)
        {
            if (!dsBuilt) RebuildDs();
            var mons = TerrainMeta.Path.Monuments.Where(m => !pub || PubOk(m.shouldDisplayOnMap ? "mon" : "hid")).Select(m => new
            {
                n = m.displayPhrase != null ? m.displayPhrase.english : "",
                p = m.name,
                v = m.shouldDisplayOnMap ? 1 : 0, // 0 = не отображается на внутриигровой карте
                x = (int)m.transform.position.x,
                z = (int)m.transform.position.z,
                r = (int)Math.Max(m.Bounds.extents.x, m.Bounds.extents.z),
                d = InDeepSea(m.transform.position) ? (int?)1 : null,
                u = (!InDeepSea(m.transform.position) && !SurfaceMon(m.name) && Under(m.transform.position)) ? (int?)1 : null
            }).ToList();

            int[] sp = new int[0];
            try
            {
                var fld = TerrainMeta.Path.GetType().GetField("OceanPatrolFar");
                var lst = fld != null ? fld.GetValue(TerrainMeta.Path) as List<Vector3> : null;
                if (lst != null) sp = lst.SelectMany(v => new[] { (int)v.x, (int)v.z }).ToArray();
            }
            catch { }

            spCount = sp.Length;
            var bytes = new byte[Res * Res];
            for (int j = 0; j < Res; j++)
                for (int i = 0; i < Res; i++)
                {
                    float nx = (i + 0.5f) / Res, nz = (j + 0.5f) / Res;
                    float h = TerrainMeta.HeightMap.GetHeight(nx, nz);
                    int cls, hq;
                    if (h < 0f) { cls = 7; hq = Mathf.Clamp((int)(-h / 2f), 0, 31); }
                    else
                    {
                        int b = TerrainMeta.BiomeMap.GetBiomeMaxType(nx, nz);
                        cls = b == 1 ? 0 : b == 2 ? 1 : b == 4 ? 2 : b == 8 ? 3 : b == 16 ? 4 : 1;
                        hq = Mathf.Clamp((int)(h / 10f), 0, 31);
                    }
                    bytes[j * Res + i] = (byte)((cls << 5) | hq);
                }

            return JsonConvert.SerializeObject(new
            {
                size = (int)TerrainMeta.Size.x,
                res = Res,
                mon = mons,
                pw = (!pub || PubOk("pw")) ? Lines(TerrainMeta.Path.Powerlines, 2) : new List<int[]>(),
                rd = (!pub || PubOk("road")) ? Lines(TerrainMeta.Path.Roads, 3) : new List<int[]>(),
                sp = (!pub || PubOk("tShipRoute")) ? sp : new int[0],
                mr = (!pub || PubOk("rail")) ? metro : new List<int[]>(),
                t = Convert.ToBase64String(bytes)
            });
        }

        // ---------- Постройки игроков ----------
        // Блоки (фундаменты, стены, потолки и т.д.) группируются по зданию (buildingID); на карту уходит рамка здания, число блоков и владелец.
        const int MaxBases = 2500;
        const float BasesTtl = 20f;
        float basesAt = -1e9f; string basesJson = "", blocksStr = ""; int blocksVer;
        const int MaxBlocks = 60000;
        readonly Dictionary<ulong, string> ownerNames = new Dictionary<ulong, string>();

        string OwnerName(ulong id)
        {
            string n;
            if (ownerNames.TryGetValue(id, out n)) return n;
            var bp = BasePlayer.FindAwakeOrSleeping(id.ToString());
            n = bp != null ? bp.displayName : (id != 0 ? id.ToString() : "?");
            if (bp != null) ownerNames[id] = n;
            return n;
        }

        // «Вид со спутника»: на карту уходят только верхние плоские блоки (фундамент, перекрытие, лестница, крыша) — по одному на клетку,
        // как будто здание сфотографировано строго сверху. Стены и всё, что ниже верхнего блока, не передаются.
        // Порядок чисел: x, z (дм), полуразмеры x, z (дм), поворот (°), высота центра (дм), высота над землёй (м), тип|материал<<4|Deep Sea<<7|вершина треугольника<<8
        // Типы: 0 фундамент, 1 перекрытие, 2 лестница/пандус, 4 крыша
        void AddTop(Dictionary<long, int[]> top, BuildingBlock b)
        {
            try
            {
                string n = (b.ShortPrefabName ?? "").ToLowerInvariant();
                int type = n.Contains("foundation") ? 0 : n.Contains("floor") ? 1 : n.Contains("stair") || n.Contains("ramp") ? 2 : n.Contains("roof") ? 4 : -1;
                if (type < 0) return;
                var o = b.WorldSpaceBounds();
                int apex = 0;
                if (n.Contains("triangle"))
                {
                    // вершина треугольника противоположна точке привязки блока (она смещена к основанию)
                    float dz = (Quaternion.Inverse(o.rotation) * (b.transform.position - o.position)).z;
                    if (Math.Abs(dz) > 0.15f) apex = dz < 0f ? 1 : 2;
                }
                var p = o.position;
                int h = Mathf.Clamp((int)(p.y - TerrainMeta.HeightMap.GetHeight(p)), -5, 120);
                int t = type | ((int)b.grade << 4) | (InDeepSea(p) ? 1 << 7 : 0) | (apex << 8);
                var rec = new[] { (int)(p.x * 10f), (int)(p.z * 10f), (int)(o.extents.x * 10f), (int)(o.extents.z * 10f), (int)o.rotation.eulerAngles.y, (int)(p.y * 10f), h, t };
                // клетка: позиция с точностью 0.5 м и форма (квадрат/треугольник): блоки друг над другом совпадают по x, z
                long key = ((long)Math.Round(p.x * 2f) * 100003L + (long)Math.Round(p.z * 2f)) * 4L + apex;
                int[] old;
                if (!top.TryGetValue(key, out old) || old[5] < rec[5]) top[key] = rec;
            }
            catch { }
        }

        [ConsoleCommand("webmap.blocks")]
        void CmdBlocks(ConsoleSystem.Arg arg) { arg.ReplyWith(BlocksJson(arg.GetInt(0))); }

        string BlocksJson(int i)
        {
            int n = Math.Max(1, (blocksStr.Length + Chunk - 1) / Chunk);
            if (i < 0 || i >= n) return "error";
            return JsonConvert.SerializeObject(new { i, n, v = blocksVer, d = blocksStr.Substring(i * Chunk, Math.Min(Chunk, blocksStr.Length - i * Chunk)) });
        }

        [ConsoleCommand("webmap.bases")]
        void CmdBases(ConsoleSystem.Arg arg) { arg.ReplyWith(BasesJson()); }

        string BasesJson()
        {
            if (Time.realtimeSinceStartup - basesAt > BasesTtl || basesJson == "")
            {
                var map = new Dictionary<uint, float[]>(); // x0, z0, x1, z1, n, sumX, sumZ
                var top = new Dictionary<long, int[]>();
                var cnt = new Dictionary<uint, Dictionary<ulong, int>>();
                foreach (var o in BaseNetworkable.serverEntities)
                {
                    var b = o as BuildingBlock;
                    if (b == null || b.IsDestroyed) continue;
                    var pos = b.transform.position;
                    float[] a;
                    if (!map.TryGetValue(b.buildingID, out a)) { a = new[] { pos.x, pos.z, pos.x, pos.z, 0f, 0f, 0f }; map[b.buildingID] = a; cnt[b.buildingID] = new Dictionary<ulong, int>(); }
                    if (pos.x < a[0]) a[0] = pos.x; if (pos.z < a[1]) a[1] = pos.z;
                    if (pos.x > a[2]) a[2] = pos.x; if (pos.z > a[3]) a[3] = pos.z;
                    a[4]++; a[5] += pos.x; a[6] += pos.z;
                    int c; var d = cnt[b.buildingID]; d.TryGetValue(b.OwnerID, out c); d[b.OwnerID] = c + 1;
                    AddTop(top, b);
                }
                var owners = new List<string>(); var oi = new Dictionary<ulong, int>();
                var list = new List<int[]>();
                foreach (var kv in map.OrderByDescending(k => k.Value[4]).Take(MaxBases))
                {
                    var a = kv.Value;
                    ulong topOwner = cnt[kv.Key].OrderByDescending(k => k.Value).First().Key; // владелец — тот, кто поставил больше всего блоков
                    int idx; if (!oi.TryGetValue(topOwner, out idx)) { idx = owners.Count; oi[topOwner] = idx; owners.Add(OwnerName(topOwner)); }
                    float cx = a[5] / a[4], cz = a[6] / a[4];
                    list.Add(new[] { (int)cx, (int)cz, (int)a[0], (int)a[1], (int)a[2], (int)a[3], (int)a[4], idx, InDeepSea(new Vector3(cx, 0f, cz)) ? 1 : 0 });
                }
                var sbk = new System.Text.StringBuilder(); int nb = 0;
                foreach (var r in top.Values)
                {
                    if (nb >= MaxBlocks) break;
                    if (nb > 0) sbk.Append(',');
                    sbk.Append(string.Join(",", r.Select(v => v.ToString()).ToArray())); nb++;
                }
                blocksStr = sbk.ToString(); blocksVer++;
                basesJson = JsonConvert.SerializeObject(new { o = owners, b = list, t = map.Count, v = blocksVer, nb });
                basesAt = Time.realtimeSinceStartup;
            }
            return basesJson;
        }

        [ConsoleCommand("webmap.live")]
        void CmdLive(ConsoleSystem.Arg arg) { arg.ReplyWith(LiveJson(false)); }

        string LiveJson(bool pub)
        {
            if (!dsBuilt) RebuildDs();
            var players = BasePlayer.activePlayerList.ToList();
            var pl = players.Where(p => !pub || PubOk("pl")).Select(p => new
            {
                n = p.displayName,
                id = pub ? PubId(p.userID) : p.UserIDString,
                x = (int)p.transform.position.x,
                y = (int)p.transform.position.y,
                z = (int)p.transform.position.z,
                r = (int)p.eyes.rotation.eulerAngles.y,
                hp = (int)p.health,
                d = InDeepSea(p.transform.position) ? (int?)1 : null,
                u = (!InDeepSea(p.transform.position) && Under(p.transform.position)) ? (int?)1 : null
            }).ToList();

            foreach (var d in kinds.Keys.Where(x => x == null || x.IsDestroyed).ToList()) { kinds.Remove(d); Rec r0; if (recs.TryGetValue(d, out r0) && r0.dead < 0) r0.dead = Time.realtimeSinceStartup; }
            var near = new List<object>();
            float r2 = NpcRadius * NpcRadius;
            foreach (var kv in kinds)
            {
                var n = kv.Key; string kind = kv.Value;
                if (pub && !PubOk(PubKey(kind, n.ShortPrefabName))) continue;
                var pos = n.transform.position;
                bool dd = InDeepSea(pos);
                bool close = kind != "a" && kind != "h"; // техника, вертолёты, самолёт, дроп, поезда — на всю карту
                if (!close)
                    foreach (var p in players)
                    {
                        float dx = p.transform.position.x - pos.x, dz = p.transform.position.z - pos.z;
                        if (dx * dx + dz * dz <= r2) { close = true; break; }
                    }
                if (!close) continue;
                near.Add(new
                {
                    id = n.GetInstanceID(),
                    n = n.ShortPrefabName,
                    t = kind,
                    x = (int)pos.x,
                    z = (int)pos.z,
                    hp = n is BaseCombatEntity ? (int)((BaseCombatEntity)n).health : -1,
                    d = dd ? (int?)1 : null,
                    u = (!dd && Under(pos)) ? (int?)1 : null
                });
            }

            object ds = null;
            if (dsAvail) ds = new { r = dsRegion, poi = (!pub || PubOk("dsPoi")) ? dsPois : new List<object>(), gv = dsGridVer, hv = dhVer, av = 1, ev = dsEvent ? 1 : 0, en = dsSide, tl = dsEvent ? DsRemaining() : null };

            return JsonConvert.SerializeObject(new { p = pl, n = near, pa = pub ? PubPaths() : Paths(), ds }, new JsonSerializerSettings { NullValueHandling = NullValueHandling.Ignore });
        }

        // =====================================================================================
        // ПУБЛИЧНАЯ КАРТА ДЛЯ ИГРОКОВ (HTTP на отдельном порту)
        // Панель кладёт в oxide/data/WebMap/: public.json (настройки: включено, порт, какие метки показывать) и www/ (страница карты и её ресурсы).
        // Плагин сам открывает порт, отдаёт страницу и те же данные, что админская карта, но только разрешённые метки.
        // Админские данные по этому порту не отдаются никогда: админская карта ходит через RCON.
        // Раз в 5 секунд плагин проверяет public.json; команда «webmap.pub» показывает состояние, «webmap.pub reload» перечитывает файл сразу.
        // ВНИМАНИЕ: нужны сокеты (System.Net). Если Oxide запущен с включённой «песочницей» uMod, плагин не скомпилируется:
        // создайте пустой файл RustDedicated_Data/Managed/oxide.disable-sandbox (это ослабляет защиту для всех плагинов).
        // =====================================================================================
        class PubCfg
        {
            public bool enabled;
            public int port = 28018;
            public List<string> allow = new List<string>();
            public Dictionary<string, List<List<string>>> cls = new Dictionary<string, List<List<string>>>();
            public Dictionary<string, string> clo = new Dictionary<string, string>();
            public List<string> keyn = new List<string>();
        }
        class IpState { public int conns; public int winStart; public int hits; public int banUntil; }

        PubCfg pcfg = new PubCfg();
        readonly HashSet<string> pAllow = new HashSet<string>();
        readonly HashSet<string> pKeyn = new HashSet<string>();
        readonly Dictionary<string, List<KeyValuePair<System.Text.RegularExpressions.Regex, string>>> pCls = new Dictionary<string, List<KeyValuePair<System.Text.RegularExpressions.Regex, string>>>();
        readonly Dictionary<string, string> pClo = new Dictionary<string, string>();
        string pubCfgJson = "{\"allow\":[]}";
        DateTime pcfgStamp = DateTime.MinValue;
        bool pcfgInit;
        string pubDir, pubWww, pubFile;
        TcpListener pubListener; System.Threading.Thread pubThread;
        volatile bool pubRun;
        string pubError = "";
        int pubTry;
        int pubActive; long pubServed;
        readonly Dictionary<string, IpState> pubIps = new Dictionary<string, IpState>();
        readonly Dictionary<string, KeyValuePair<int, string>> pubCache = new Dictionary<string, KeyValuePair<int, string>>();
        readonly Dictionary<string, object> pubKeyLocks = new Dictionary<string, object>();
        readonly object pubLock = new object();
        readonly Dictionary<string, byte[]> pubFiles = new Dictionary<string, byte[]>();
        readonly ulong pubSalt = ((ulong)new System.Random().Next() << 32) ^ (ulong)Environment.TickCount;
        const int PubMaxActive = 64, PubMaxPerIp = 8, PubWindowMs = 10000, PubMaxHits = 150, PubBanMs = 30000;
        static readonly System.Text.RegularExpressions.Regex PubCmdRe = new System.Text.RegularExpressions.Regex(@"^(static|live|bases|blocks \d{1,4}|image \d{1,3}( [0-9.]{1,4})?|deepimage \d{1,3}|deepjpg \d{1,3})$");

        void StartPub()
        {
            pubDir = System.IO.Path.Combine(Interface.Oxide.DataDirectory, "WebMap");
            pubWww = System.IO.Path.Combine(pubDir, "www");
            pubFile = System.IO.Path.Combine(pubDir, "public.json");
            PubCheckCfg();
            timer.Every(5f, PubCheckCfg);
        }

        void Unload() { PubStop(); }

        // ---- настройки ----
        bool PubOk(string key) { return key != null && pAllow.Contains(key); }

        string PubKey(string t, string shortName)
        {
            string kn = (shortName ?? "").ToLowerInvariant();
            if (pKeyn.Contains(kn)) return kn;
            List<KeyValuePair<System.Text.RegularExpressions.Regex, string>> rules;
            if (!pCls.TryGetValue(t, out rules)) return t;
            foreach (var r in rules) if (r.Key.IsMatch(kn)) return r.Value;
            string o;
            return pClo.TryGetValue(t, out o) ? o : t;
        }

        string PubId(ulong id)
        {
            unchecked { ulong x = (id ^ pubSalt) * 11400714819323198485UL; return (x >> 20).ToString("x"); }
        }

        List<object> PubPaths()
        {
            float now = Time.realtimeSinceStartup;
            bool tPlane = PubOk("tPlane"), tRoute = PubOk("tShipRoute");
            var res = new List<object>();
            foreach (var r in recs.Values)
            {
                while (r.t.Count > 0 && now - r.t[0] > Ttl) { r.t.RemoveAt(0); r.p.RemoveRange(0, 2); }
                string tk = r.kind == "heli" ? "tHeli" : r.kind == "ch47" ? "tCh47" : r.kind == "ship" ? "tShip" : null;
                bool trail = tk != null && PubOk(tk);
                bool plane = r.kind == "plane" && tPlane;
                bool route = r.kind == "ship" && tRoute;
                if (!trail && !plane && !route) continue;
                res.Add(new { k = r.kind, p = trail ? r.p.ToArray() : new int[0], s = plane ? r.s : null, e = plane ? r.e : null, dp = plane ? r.dp : null, x = route ? r.ex : null });
            }
            return res;
        }

        void PubCheckCfg()
        {
            try
            {
                DateTime st = System.IO.File.Exists(pubFile) ? System.IO.File.GetLastWriteTimeUtc(pubFile) : DateTime.MinValue;
                if (pcfgInit && st == pcfgStamp)
                {
                    // порт мог быть занят в прошлый раз — пробуем снова не чаще раза в 30 секунд
                    if (pcfg.enabled && pubListener == null && unchecked(Environment.TickCount - pubTry) > 30000) { PubStop(); PubStart(pcfg.port); }
                    return;
                }
                pcfgInit = true; pcfgStamp = st;
                PubCfg c = null;
                if (st != DateTime.MinValue) c = JsonConvert.DeserializeObject<PubCfg>(System.IO.File.ReadAllText(pubFile));
                if (c == null) c = new PubCfg();
                bool restart = c.enabled != pcfg.enabled || c.port != pcfg.port || pubListener == null;
                pcfg = c;
                pAllow.Clear(); foreach (var k in c.allow ?? new List<string>()) pAllow.Add(k);
                pKeyn.Clear(); foreach (var k in c.keyn ?? new List<string>()) pKeyn.Add((k ?? "").ToLowerInvariant());
                pClo.Clear(); if (c.clo != null) foreach (var kv in c.clo) pClo[kv.Key] = kv.Value;
                pCls.Clear();
                if (c.cls != null)
                    foreach (var kv in c.cls)
                    {
                        var list = new List<KeyValuePair<System.Text.RegularExpressions.Regex, string>>();
                        foreach (var rule in kv.Value)
                        {
                            if (rule == null || rule.Count < 2) continue;
                            try { list.Add(new KeyValuePair<System.Text.RegularExpressions.Regex, string>(new System.Text.RegularExpressions.Regex(rule[0]), rule[1])); }
                            catch (Exception ex) { PrintWarning("Публичная карта: плохое правило «" + rule[0] + "»: " + ex.Message); }
                        }
                        pCls[kv.Key] = list;
                    }
                pubCfgJson = JsonConvert.SerializeObject(new { allow = pAllow.ToArray() });
                lock (pubLock) { pubCache.Clear(); }
                if (restart) { PubStop(); if (c.enabled) PubStart(c.port); else pubError = ""; }
            }
            catch (Exception ex) { PrintWarning("Публичная карта: не удалось прочитать public.json: " + ex.Message); }
        }

        // ---- сервер ----
        void PubStart(int port)
        {
            pubError = ""; pubTry = Environment.TickCount;
            if (port < 1024 || port > 65535) { pubError = "Недопустимый порт " + port; PrintWarning("Публичная карта: " + pubError); return; }
            try
            {
                var l = new TcpListener(IPAddress.Any, port);
                l.Start(64);
                pubListener = l; pubRun = true;
                pubThread = new System.Threading.Thread(PubAccept) { IsBackground = true, Name = "WebMapPub" };
                pubThread.Start(l);
                Puts("Публичная карта: порт " + port);
            }
            catch (Exception ex)
            {
                pubListener = null; pubRun = false;
                pubError = ex is SocketException && ((SocketException)ex).SocketErrorCode == SocketError.AddressAlreadyInUse ? "Порт " + port + " уже занят другой программой" : ex.Message;
                PrintWarning("Публичная карта не запущена: " + pubError);
            }
        }

        void PubStop()
        {
            pubRun = false;
            var l = pubListener; pubListener = null;
            if (l != null) { try { l.Stop(); } catch { } }
        }

        void PubAccept(object o)
        {
            var l = (TcpListener)o;
            while (pubRun)
            {
                TcpClient c;
                try { c = l.AcceptTcpClient(); }
                catch { if (!pubRun) break; System.Threading.Thread.Sleep(50); continue; }
                if (System.Threading.Interlocked.Increment(ref pubActive) > PubMaxActive)
                {
                    System.Threading.Interlocked.Decrement(ref pubActive);
                    try { c.Close(); } catch { }
                    continue;
                }
                System.Threading.ThreadPool.QueueUserWorkItem(PubHandle, c);
            }
        }

        // Лимиты по IP: не больше PubMaxPerIp одновременных соединений и PubMaxHits запросов за окно; нарушитель блокируется на PubBanMs
        bool PubEnter(string ip)
        {
            lock (pubIps)
            {
                IpState s;
                if (!pubIps.TryGetValue(ip, out s)) { s = new IpState { winStart = Environment.TickCount }; pubIps[ip] = s; }
                int now = Environment.TickCount;
                if (s.banUntil != 0 && unchecked(now - s.banUntil) < 0) return false;
                if (unchecked(now - s.winStart) > PubWindowMs) { s.winStart = now; s.hits = 0; s.banUntil = 0; }
                if (s.conns >= PubMaxPerIp) return false;
                if (++s.hits > PubMaxHits) { s.banUntil = unchecked(now + PubBanMs); if (s.banUntil == 0) s.banUntil = 1; return false; }
                s.conns++;
                if (pubIps.Count > 5000) { var old = pubIps.Where(kv => kv.Value.conns == 0 && unchecked(now - kv.Value.winStart) > 60000).Select(kv => kv.Key).ToList(); foreach (var k in old) pubIps.Remove(k); }
                return true;
            }
        }

        void PubLeave(string ip)
        {
            lock (pubIps) { IpState s; if (pubIps.TryGetValue(ip, out s) && s.conns > 0) s.conns--; }
        }

        void PubHandle(object o)
        {
            var c = (TcpClient)o; string ip = "?"; bool entered = false;
            try
            {
                var ep = c.Client.RemoteEndPoint as IPEndPoint;
                if (ep != null) ip = ep.Address.ToString();
                c.ReceiveTimeout = 5000; c.SendTimeout = 20000;
                var ns = c.GetStream();
                entered = PubEnter(ip);
                if (!entered) { PubSend(ns, 429, "Too Many Requests", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Слишком много запросов, подождите немного."), false, false, "no-store"); return; }
                var buf = new byte[8192]; int len = 0;
                while (len < buf.Length)
                {
                    int r = ns.Read(buf, len, buf.Length - len);
                    if (r <= 0) break;
                    len += r;
                    if (Encoding.ASCII.GetString(buf, Math.Max(0, len - r - 3), Math.Min(len, r + 3)).Contains("\r\n\r\n")) break;
                }
                string head = Encoding.ASCII.GetString(buf, 0, len);
                int e = head.IndexOf("\r\n", StringComparison.Ordinal);
                if (e <= 0) return;
                var parts = head.Substring(0, e).Split(' ');
                if (parts.Length < 2) return;
                bool headOnly = parts[0] == "HEAD";
                if (parts[0] != "GET" && !headOnly) { PubSend(ns, 405, "Method Not Allowed", "text/plain; charset=utf-8", Encoding.ASCII.GetBytes("405"), false, false, "no-store"); return; }
                bool gz = head.IndexOf("gzip", StringComparison.OrdinalIgnoreCase) >= 0;
                string target = parts[1], path = target, query = "";
                int q = target.IndexOf('?');
                if (q >= 0) { path = target.Substring(0, q); query = target.Substring(q + 1); }
                System.Threading.Interlocked.Increment(ref pubServed);

                if (path == "/c") { PubApi(ns, query, gz, headOnly); return; }
                if (path == "/pub/cfg") { PubSend(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(pubCfgJson), gz, headOnly, "no-store"); return; }
                PubFile(ns, path, gz, headOnly);
            }
            catch { /* клиент ушёл или таймаут — это нормально */ }
            finally
            {
                if (entered) PubLeave(ip);
                System.Threading.Interlocked.Decrement(ref pubActive);
                try { c.Close(); } catch { }
            }
        }

        static string PubQuery(string query, string name)
        {
            foreach (var kv in query.Split('&'))
            {
                int i = kv.IndexOf('=');
                if (i > 0 && kv.Substring(0, i) == name) { try { return Uri.UnescapeDataString(kv.Substring(i + 1).Replace('+', ' ')); } catch { return null; } }
            }
            return null;
        }

        void PubApi(System.IO.Stream ns, string query, bool gz, bool headOnly)
        {
            string cmd = (PubQuery(query, "c") ?? "").Trim();
            if (cmd.StartsWith("webmap.")) cmd = cmd.Substring(7);
            if (!PubCmdRe.IsMatch(cmd)) { PubSend(ns, 404, "Not Found", "text/plain; charset=utf-8", Encoding.ASCII.GetBytes("404"), false, headOnly, "no-store"); return; }
            string body = PubReply(cmd);
            if (body == null) { PubSend(ns, 503, "Service Unavailable", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Сервер занят, повторите позже."), false, headOnly, "no-store"); return; }
            PubSend(ns, 200, "OK", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(body), gz, headOnly, "no-store");
        }

        // Ответ с кэшем: данные собирает главный поток сервера (Unity API из других потоков вызывать нельзя), повторные запросы получают готовую строку
        string PubReply(string cmd)
        {
            string name = cmd.Split(' ')[0];
            int ttl = name == "live" ? 1000 : name == "static" ? 600000 : (name == "bases" || name == "blocks") ? 15000 : 5000;
            object kl;
            lock (pubLock) { if (!pubKeyLocks.TryGetValue(cmd, out kl)) { kl = new object(); pubKeyLocks[cmd] = kl; } }
            lock (kl)
            {
                lock (pubLock)
                {
                    KeyValuePair<int, string> hit;
                    if (pubCache.TryGetValue(cmd, out hit) && unchecked(Environment.TickCount - hit.Key) < ttl) return hit.Value;
                }
                string res = null; var done = new System.Threading.ManualResetEvent(false);
                Interface.Oxide.NextTick(() =>
                {
                    try { if (pubRun) res = PubCompute(cmd); }
                    catch (Exception ex) { PrintWarning("Публичная карта, «" + cmd + "»: " + ex.Message); }
                    finally { done.Set(); }
                });
                if (!done.WaitOne(name == "image" ? 120000 : 20000)) return null;
                if (res == null) return null;
                lock (pubLock) { pubCache[cmd] = new KeyValuePair<int, string>(Environment.TickCount, res); }
                return res;
            }
        }

        string PubCompute(string cmd)
        {
            var a = cmd.Split(' ');
            int i = a.Length > 1 ? int.Parse(a[1]) : 0;
            switch (a[0])
            {
                case "static": return StaticJson(true);
                case "live": return LiveJson(true);
                case "bases": return PubOk("bases") ? BasesJson() : "{\"o\":[],\"b\":[],\"t\":0,\"v\":0,\"nb\":0}";
                case "blocks": return PubOk("bases") ? BlocksJson(i) : "error";
                case "image": return ImageJson(i, false, -1f);   // масштаб посетитель менять не может
                case "deepimage": return DeepImageJson(i);
                case "deepjpg": return DeepJpgJson(i);
            }
            return null;
        }

        static string PubMime(string ext)
        {
            switch (ext)
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": return "application/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".svg": return "image/svg+xml";
                case ".png": return "image/png";
                case ".json": return "application/json; charset=utf-8";
                case ".ico": return "image/x-icon";
            }
            return null;
        }

        void PubFile(System.IO.Stream ns, string path, bool gz, bool headOnly)
        {
            try { path = Uri.UnescapeDataString(path); } catch { }
            if (path == "/") path = "/index.html";
            if (path.Contains("..") || path.Contains("\\") || path.Contains("//") || path.Contains("\0") || !path.StartsWith("/")) { PubSend(ns, 404, "Not Found", "text/plain; charset=utf-8", Encoding.ASCII.GetBytes("404"), false, headOnly, "no-store"); return; }
            string mime = PubMime(System.IO.Path.GetExtension(path).ToLowerInvariant());
            string full = null;
            if (mime != null && pubWww != null)
            {
                try
                {
                    string root = System.IO.Path.GetFullPath(pubWww).TrimEnd('/', '\\') + System.IO.Path.DirectorySeparatorChar;
                    string f = System.IO.Path.GetFullPath(System.IO.Path.Combine(pubWww, path.TrimStart('/')));
                    if (f.StartsWith(root, StringComparison.Ordinal) && System.IO.File.Exists(f)) full = f;
                }
                catch { }
            }
            if (full == null)
            {
                bool index = path == "/index.html";
                PubSend(ns, 404, "Not Found", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(index ? "Карта не установлена: панель ещё не скопировала файлы публичной карты." : "404"), false, headOnly, "no-store");
                return;
            }
            string key = full + "|" + System.IO.File.GetLastWriteTimeUtc(full).Ticks;
            byte[] data;
            lock (pubFiles)
            {
                if (!pubFiles.TryGetValue(key, out data))
                {
                    if (pubFiles.Count > 400) pubFiles.Clear();
                    data = System.IO.File.ReadAllBytes(full);
                    pubFiles[key] = data;
                }
            }
            PubSend(ns, 200, "OK", mime, data, gz && (mime.StartsWith("text/") || mime.StartsWith("application/") || mime == "image/svg+xml"), headOnly, path == "/index.html" ? "no-cache" : "public, max-age=300");
        }

        static byte[] PubGzip(byte[] b)
        {
            using (var ms = new System.IO.MemoryStream())
            {
                using (var g = new System.IO.Compression.GZipStream(ms, System.IO.Compression.CompressionMode.Compress, true)) g.Write(b, 0, b.Length);
                return ms.ToArray();
            }
        }

        void PubSend(System.IO.Stream ns, int code, string status, string ctype, byte[] body, bool gz, bool headOnly, string cache)
        {
            bool zipped = false;
            if (gz && body.Length > 1024) { body = PubGzip(body); zipped = true; }
            var sb = new StringBuilder();
            sb.Append("HTTP/1.1 ").Append(code).Append(' ').Append(status).Append("\r\n");
            sb.Append("Content-Type: ").Append(ctype).Append("\r\n");
            sb.Append("Content-Length: ").Append(body.Length).Append("\r\n");
            sb.Append("Cache-Control: ").Append(cache).Append("\r\n");
            if (zipped) sb.Append("Content-Encoding: gzip\r\n");
            sb.Append("Vary: Accept-Encoding\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
            var h = Encoding.ASCII.GetBytes(sb.ToString());
            ns.Write(h, 0, h.Length);
            if (!headOnly) ns.Write(body, 0, body.Length);
            ns.Flush();
        }

        // Состояние публичной карты (для панели): webmap.pub — статус, webmap.pub reload — перечитать public.json
        [ConsoleCommand("webmap.pub")]
        void CmdPub(ConsoleSystem.Arg arg)
        {
            if (!(arg.Connection == null || arg.IsAdmin)) return;
            if (arg.GetString(0, "") == "reload") { pcfgInit = false; PubCheckCfg(); }
            arg.ReplyWith(JsonConvert.SerializeObject(new { enabled = pcfg.enabled, port = pcfg.port, listening = pubListener != null && pubRun, error = pubError, active = pubActive, served = pubServed, keys = pAllow.Count }));
        }
    }
}
