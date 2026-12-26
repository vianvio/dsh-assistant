using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Media;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;

namespace DshAssistantHelper
{
    internal static class PetProtocol
    {
        public const int Version = 1;
        private static readonly object WriteLock = new object();
        private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer
        {
            MaxJsonLength = 16 * 1024 * 1024
        };
        private static StreamWriter _stdout;

        public static void InitStdio()
        {
            var utf8NoBom = new UTF8Encoding(false);
            _stdout = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom);
            _stdout.AutoFlush = true;
        }

        public static StreamReader OpenStdinReader()
        {
            return new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        }

        public static Dictionary<string, object> Decode(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return null;
            try
            {
                var obj = Serializer.DeserializeObject(line.Trim()) as Dictionary<string, object>;
                if (obj == null) return null;
                int ver;
                if (!TryGetInt(obj, "v", out ver) || ver != Version) return null;
                var kind = GetString(obj, "kind");
                if (string.IsNullOrEmpty(kind)) return null;
                return obj;
            }
            catch
            {
                return null;
            }
        }

        public static void Write(Dictionary<string, object> payload)
        {
            var msg = new Dictionary<string, object>(payload);
            msg["v"] = Version;
            if (!msg.ContainsKey("ts"))
            {
                msg["ts"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            }
            string json;
            try
            {
                json = Serializer.Serialize(msg);
            }
            catch
            {
                json = "{\"v\":1,\"kind\":\"error\",\"message\":\"encode failed\"}";
            }
            lock (WriteLock)
            {
                try
                {
                    if (_stdout == null) InitStdio();
                    _stdout.Write(json);
                    _stdout.Write('\n');
                    _stdout.Flush();
                }
                catch
                {
                    // stdout pipe closed
                }
            }
        }

        public static string SerializeJson(object obj)
        {
            return Serializer.Serialize(obj);
        }

        public static Dictionary<string, object> DeserializeDict(string json)
        {
            return Serializer.DeserializeObject(json) as Dictionary<string, object>;
        }

        public static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return null;
            var s = dict[key] as string;
            return string.IsNullOrEmpty(s) ? null : s;
        }

        public static bool TryGetBool(Dictionary<string, object> dict, string key, out bool value)
        {
            value = false;
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return false;
            if (dict[key] is bool)
            {
                value = (bool)dict[key];
                return true;
            }
            return false;
        }

        public static bool TryGetInt(Dictionary<string, object> dict, string key, out int value)
        {
            value = 0;
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return false;
            var raw = dict[key];
            if (raw is int) { value = (int)raw; return true; }
            if (raw is long) { value = (int)(long)raw; return true; }
            if (raw is double) { value = (int)Math.Round((double)raw); return true; }
            if (raw is decimal) { value = (int)Math.Round((decimal)raw); return true; }
            var s = raw as string;
            if (s != null && int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)) return true;
            return false;
        }

        public static bool TryGetDouble(Dictionary<string, object> dict, string key, out double value)
        {
            value = 0;
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return false;
            var raw = dict[key];
            if (raw is double) { value = (double)raw; return true; }
            if (raw is int) { value = (int)raw; return true; }
            if (raw is long) { value = (long)raw; return true; }
            if (raw is decimal) { value = (double)(decimal)raw; return true; }
            if (raw is float) { value = (float)raw; return true; }
            var s = raw as string;
            if (s != null && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out value)) return true;
            return false;
        }

        public static IEnumerable<object> GetList(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return null;
            var arr = dict[key] as object[];
            if (arr != null) return arr;
            var list = dict[key] as IEnumerable;
            if (list != null && !(dict[key] is string))
            {
                var outList = new List<object>();
                foreach (var item in list) outList.Add(item);
                return outList;
            }
            return null;
        }
    }

    internal static class PetConfigRules
    {
        public const double DefaultScale = 0.4;
        public const double ScaleMin = 0.15;
        public const double ScaleMax = 2.0;
        public const int AutoInteractMinSeconds = 5;
        public const int AutoInteractMaxSeconds = 300;
        public const int AutoInteractDefaultSeconds = 10;

        public static double ClampScale(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return DefaultScale;
            var clamped = Math.Max(ScaleMin, Math.Min(ScaleMax, value));
            return Math.Round(clamped * 100.0, MidpointRounding.AwayFromZero) / 100.0;
        }

        public static int ClampAutoInteractSeconds(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return AutoInteractDefaultSeconds;
            var rounded = (int)Math.Round(value, MidpointRounding.AwayFromZero);
            return Math.Max(AutoInteractMinSeconds, Math.Min(AutoInteractMaxSeconds, rounded));
        }
    }

    internal sealed class PetLayoutSnapshot
    {
        public double? X;
        public double? Y;
        public double? Scale;
        public bool? BubbleEnabled;
        public string BubbleTheme;
        public bool? ReducedMotion;
        public bool? SoundEnabled;
    }

    internal sealed class PetLayoutStore
    {
        private readonly string _path;

        public PetLayoutStore(string explicitPath)
        {
            if (!string.IsNullOrEmpty(explicitPath))
            {
                _path = explicitPath;
            }
            else
            {
                var appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (string.IsNullOrEmpty(appData)) appData = Path.GetTempPath();
                _path = Path.Combine(appData, "dsh-assistant", "layout.json");
            }
        }

        public PetLayoutSnapshot Load()
        {
            try
            {
                if (!File.Exists(_path)) return null;
                var json = File.ReadAllText(_path, new UTF8Encoding(false));
                var dict = PetProtocol.DeserializeDict(json);
                if (dict == null) return null;
                var snap = new PetLayoutSnapshot();
                double d;
                bool b;
                if (PetProtocol.TryGetDouble(dict, "x", out d)) snap.X = d;
                if (PetProtocol.TryGetDouble(dict, "y", out d)) snap.Y = d;
                if (PetProtocol.TryGetDouble(dict, "scale", out d)) snap.Scale = PetConfigRules.ClampScale(d);
                if (PetProtocol.TryGetBool(dict, "bubbleEnabled", out b)) snap.BubbleEnabled = b;
                snap.BubbleTheme = PetProtocol.GetString(dict, "bubbleTheme");
                if (PetProtocol.TryGetBool(dict, "reducedMotion", out b)) snap.ReducedMotion = b;
                if (PetProtocol.TryGetBool(dict, "soundEnabled", out b)) snap.SoundEnabled = b;
                return snap;
            }
            catch
            {
                return null;
            }
        }

        public void Save(PetLayoutSnapshot snap)
        {
            if (snap == null) return;
            try
            {
                var dir = Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                var dict = new Dictionary<string, object>();
                if (snap.X.HasValue) dict["x"] = Math.Round(snap.X.Value, 1);
                if (snap.Y.HasValue) dict["y"] = Math.Round(snap.Y.Value, 1);
                if (snap.Scale.HasValue) dict["scale"] = snap.Scale.Value;
                if (snap.BubbleEnabled.HasValue) dict["bubbleEnabled"] = snap.BubbleEnabled.Value;
                if (!string.IsNullOrEmpty(snap.BubbleTheme)) dict["bubbleTheme"] = snap.BubbleTheme;
                if (snap.ReducedMotion.HasValue) dict["reducedMotion"] = snap.ReducedMotion.Value;
                if (snap.SoundEnabled.HasValue) dict["soundEnabled"] = snap.SoundEnabled.Value;
                File.WriteAllText(_path, PetProtocol.SerializeJson(dict), new UTF8Encoding(false));
            }
            catch
            {
                // best effort
            }
        }
    }

    internal sealed class PetClip
    {
        public string Name;
        public string File;
        public string RootDir;
        public double Width = 200;
        public double Height = 240;
        public double Top = 0;
        public double Scale = 1.0;
        public List<string> Frames = new List<string>();
        public int FrameMs = 50;
        public string LoopMode = "loop"; // loop | pingpong | once
        public double Weight = 1.0;
        public bool Enabled = true;

        public bool IsAnimated { get { return Frames.Count > 1; } }
        public double EffectiveWidth { get { return Width * Scale; } }
        public double EffectiveHeight { get { return Height * Scale; } }
    }

    internal sealed class PetManifest
    {
        public static readonly string[] ManifestFileNames = new[] { "pet-skin.json", "pet-manifest.json" };
        public static readonly HashSet<string> SupportedExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".webp", ".png", ".jpg", ".jpeg"
        };

        public int FormatVersion = 4;
        public string Id = "builtin";
        public string Name = "默认形象";
        public string SelfName;
        public string RenderMode = "smooth";
        public double? DefaultScale;
        public double HeadRatio = 0.45;
        public double TailRatio = 0.72;
        public double BubbleBand = 84;
        public string RootDir;
        public Dictionary<string, PetClip> Clips = new Dictionary<string, PetClip>(StringComparer.Ordinal);
        public Dictionary<string, List<string>> States = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        public Dictionary<string, List<string>> Actions = new Dictionary<string, List<string>>(StringComparer.Ordinal);

        public PetClip GetClip(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            PetClip c;
            return Clips.TryGetValue(name, out c) ? c : null;
        }

        public List<string> VariantsForState(string state)
        {
            List<string> list;
            if (!string.IsNullOrEmpty(state) && States.TryGetValue(state, out list))
            {
                var enabled = list.Where(n => Clips.ContainsKey(n) && Clips[n].Enabled).ToList();
                if (enabled.Count > 0) return enabled;
            }
            if (state != "IDLE" && States.TryGetValue("IDLE", out list))
            {
                var enabled = list.Where(n => Clips.ContainsKey(n) && Clips[n].Enabled).ToList();
                if (enabled.Count > 0) return enabled;
            }
            var allEnabled = Clips.Keys.Where(n => Clips[n].Enabled).OrderBy(n => n, StringComparer.Ordinal).ToList();
            if (allEnabled.Count > 0) return allEnabled;
            return Clips.Keys.OrderBy(n => n, StringComparer.Ordinal).ToList();
        }

        public List<string> VariantsForAction(string action)
        {
            List<string> list;
            if (string.IsNullOrEmpty(action) || !Actions.TryGetValue(action, out list)) return new List<string>();
            return list.Where(n => Clips.ContainsKey(n) && Clips[n].Enabled).ToList();
        }

        public List<string> EnabledClipNames()
        {
            return Clips.Keys.Where(n => Clips[n].Enabled).OrderBy(n => n, StringComparer.Ordinal).ToList();
        }

        public static string ResolveTarget(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            try
            {
                if (Directory.Exists(path))
                {
                    foreach (var name in ManifestFileNames)
                    {
                        var candidate = Path.Combine(path, name);
                        if (File.Exists(candidate)) return Path.GetFullPath(candidate);
                    }
                    return Path.GetFullPath(path);
                }
                if (File.Exists(path)) return Path.GetFullPath(path);
            }
            catch
            {
                // ignore invalid path
            }
            return null;
        }

        public static PetManifest Load(string targetPath, string fallbackManifestPath, int depth = 0)
        {
            if (string.IsNullOrEmpty(targetPath)) throw new FileNotFoundException("manifest path empty");
            if (Directory.Exists(targetPath))
            {
                foreach (var name in ManifestFileNames)
                {
                    var candidate = Path.Combine(targetPath, name);
                    if (File.Exists(candidate)) return LoadFile(candidate, fallbackManifestPath, depth);
                }
                return LoadDirectoryAuto(targetPath);
            }
            return LoadFile(targetPath, fallbackManifestPath, depth);
        }

        private static PetManifest LoadDirectoryAuto(string dir)
        {
            var m = new PetManifest
            {
                FormatVersion = 5,
                Id = Path.GetFileName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) ?? "custom",
                Name = Path.GetFileName(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)) ?? "自定义形象",
                RootDir = Path.GetFullPath(dir)
            };
            var stateMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { "idle", "IDLE" }, { "disconnected", "IDLE" },
                { "thinking", "THINKING" }, { "working", "WORKING" },
                { "waiting", "WAITING" }, { "success", "SUCCESS" }, { "error", "ERROR" }
            };
            var actionNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "pat", "poke", "feed", "praise" };

            foreach (var file in Directory.GetFiles(dir, "*.*", SearchOption.AllDirectories))
            {
                var ext = Path.GetExtension(file);
                if (!SupportedExts.Contains(ext)) continue;
                var rel = MakeRelativePath(dir, file);
                var segs = rel.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries);
                var clipName = Path.GetFileNameWithoutExtension(file);
                if (!m.Clips.ContainsKey(clipName))
                {
                    m.Clips[clipName] = new PetClip
                    {
                        Name = clipName,
                        File = rel,
                        RootDir = m.RootDir,
                        Frames = new List<string> { rel },
                        Width = 200,
                        Height = 240,
                        FrameMs = 50
                    };
                }
                if (segs.Length >= 2)
                {
                    string mappedState;
                    if (stateMap.TryGetValue(segs[0], out mappedState))
                    {
                        AddUnique(m.States, mappedState, clipName);
                    }
                    else if (actionNames.Contains(segs[0]))
                    {
                        AddUnique(m.Actions, segs[0].ToLowerInvariant(), clipName);
                    }
                }
            }
            if (m.Clips.Count == 0) throw new InvalidDataException("directory contains no supported images");
            if (m.States.Count == 0) m.States["IDLE"] = m.Clips.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
            return m;
        }

        private static PetManifest LoadFile(string filePath, string fallbackManifestPath, int depth)
        {
            var json = File.ReadAllText(filePath, new UTF8Encoding(false));
            var rootObj = PetProtocol.DeserializeDict(json);
            if (rootObj == null) throw new InvalidDataException("manifest root is not an object");

            var rootDir = Path.GetDirectoryName(Path.GetFullPath(filePath));
            var isSkinFile = string.Equals(Path.GetFileName(filePath), "pet-skin.json", StringComparison.OrdinalIgnoreCase);
            int version;
            if (!PetProtocol.TryGetInt(rootObj, "formatVersion", out version))
            {
                version = isSkinFile ? 5 : 4;
            }

            PetManifest baseManifest = null;
            var extendsId = PetProtocol.GetString(rootObj, "extends");
            if (extendsId == "builtin" && depth < 2 && !string.IsNullOrEmpty(fallbackManifestPath))
            {
                var resolvedFallback = ResolveTarget(fallbackManifestPath);
                if (!string.IsNullOrEmpty(resolvedFallback) &&
                    !string.Equals(Path.GetFullPath(resolvedFallback), Path.GetFullPath(filePath), StringComparison.OrdinalIgnoreCase))
                {
                    try { baseManifest = Load(resolvedFallback, null, depth + 1); } catch { baseManifest = null; }
                }
            }

            var mergedClips = new Dictionary<string, PetClip>(StringComparer.Ordinal);
            if (baseManifest != null)
            {
                foreach (var kv in baseManifest.Clips) mergedClips[kv.Key] = kv.Value;
            }

            var rawClips = rootObj.ContainsKey("clips") ? rootObj["clips"] as Dictionary<string, object> : null;
            if (rawClips != null)
            {
                foreach (var kv in rawClips)
                {
                    var entry = kv.Value as Dictionary<string, object>;
                    if (entry == null) continue;
                    var clip = ParseClip(kv.Key, entry, rootDir);
                    if (clip != null) mergedClips[kv.Key] = clip;
                }
            }
            if (mergedClips.Count == 0) throw new InvalidDataException("manifest has no clips");

            var mergedStates = new Dictionary<string, List<string>>(StringComparer.Ordinal);
            if (baseManifest != null)
            {
                foreach (var kv in baseManifest.States) mergedStates[kv.Key] = new List<string>(kv.Value);
            }
            var ownStates = ParseVariantTable(rootObj.ContainsKey("states") ? rootObj["states"] as Dictionary<string, object> : null, mergedClips);
            var legacyIdle = new List<string>();
            foreach (var kv in ownStates)
            {
                if (string.Equals(kv.Key, "disconnected", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (var n in kv.Value) if (!legacyIdle.Contains(n)) legacyIdle.Add(n);
                }
                else if (kv.Value.Count > 0)
                {
                    mergedStates[kv.Key] = kv.Value;
                }
            }
            if (legacyIdle.Count > 0)
            {
                List<string> idleList;
                if (!mergedStates.TryGetValue("IDLE", out idleList))
                {
                    idleList = new List<string>();
                    mergedStates["IDLE"] = idleList;
                }
                foreach (var n in legacyIdle) if (!idleList.Contains(n)) idleList.Add(n);
            }
            if (mergedStates.Count == 0)
            {
                mergedStates["IDLE"] = mergedClips.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
            }

            var mergedActions = new Dictionary<string, List<string>>(StringComparer.Ordinal);
            if (baseManifest != null)
            {
                foreach (var kv in baseManifest.Actions) mergedActions[kv.Key] = new List<string>(kv.Value);
            }
            var ownActions = ParseVariantTable(rootObj.ContainsKey("actions") ? rootObj["actions"] as Dictionary<string, object> : null, mergedClips);
            foreach (var kv in ownActions)
            {
                if (kv.Value.Count > 0) mergedActions[kv.Key] = kv.Value;
            }

            var m = new PetManifest
            {
                FormatVersion = version,
                Id = PetProtocol.GetString(rootObj, "id") ?? (baseManifest != null ? baseManifest.Id : "builtin"),
                Name = PetProtocol.GetString(rootObj, "name") ?? (baseManifest != null ? baseManifest.Name : "默认形象"),
                SelfName = PetProtocol.GetString(rootObj, "selfName") ?? (baseManifest != null ? baseManifest.SelfName : null),
                RenderMode = PetProtocol.GetString(rootObj, "renderMode") ?? (baseManifest != null ? baseManifest.RenderMode : "smooth"),
                RootDir = rootDir,
                Clips = mergedClips,
                States = mergedStates,
                Actions = mergedActions
            };

            double d;
            if (PetProtocol.TryGetDouble(rootObj, "defaultScale", out d)) m.DefaultScale = PetConfigRules.ClampScale(d);
            else if (baseManifest != null) m.DefaultScale = baseManifest.DefaultScale;

            if (PetProtocol.TryGetDouble(rootObj, "bubbleBand", out d) && d > 0) m.BubbleBand = d;
            else if (baseManifest != null) m.BubbleBand = baseManifest.BubbleBand;

            var zones = rootObj.ContainsKey("clickZones") ? rootObj["clickZones"] as Dictionary<string, object> : null;
            if (zones != null)
            {
                if (PetProtocol.TryGetDouble(zones, "head", out d) || PetProtocol.TryGetDouble(zones, "headRatio", out d))
                    m.HeadRatio = Math.Max(0.1, Math.Min(0.9, d));
                if (PetProtocol.TryGetDouble(zones, "tail", out d) || PetProtocol.TryGetDouble(zones, "tailRatio", out d))
                    m.TailRatio = Math.Max(0.1, Math.Min(0.9, d));
            }
            else if (baseManifest != null)
            {
                m.HeadRatio = baseManifest.HeadRatio;
                m.TailRatio = baseManifest.TailRatio;
            }

            return m;
        }

        private static PetClip ParseClip(string name, Dictionary<string, object> entry, string rootDir)
        {
            var clip = new PetClip
            {
                Name = name,
                RootDir = rootDir,
                File = PetProtocol.GetString(entry, "file")
            };

            double d;
            int iv;
            bool bv;
            if (PetProtocol.TryGetDouble(entry, "width", out d) && d > 0) clip.Width = d;
            if (PetProtocol.TryGetDouble(entry, "height", out d) && d > 0) clip.Height = d;
            if (PetProtocol.TryGetDouble(entry, "top", out d) && d >= 0) clip.Top = d;
            if (PetProtocol.TryGetDouble(entry, "scale", out d) && d > 0) clip.Scale = Math.Max(0.2, Math.Min(4.0, d));
            if (PetProtocol.TryGetInt(entry, "frameMs", out iv)) clip.FrameMs = Math.Max(16, Math.Min(2000, iv));
            if (PetProtocol.TryGetDouble(entry, "weight", out d) && d > 0) clip.Weight = d;
            if (PetProtocol.TryGetBool(entry, "enabled", out bv)) clip.Enabled = bv;

            var loopMode = PetProtocol.GetString(entry, "loopMode");
            if (!string.IsNullOrEmpty(loopMode))
            {
                clip.LoopMode = loopMode;
            }
            else if (PetProtocol.TryGetBool(entry, "loop", out bv))
            {
                clip.LoopMode = bv ? "loop" : "once";
            }

            var explicitFrames = PetProtocol.GetList(entry, "frames");
            if (explicitFrames != null)
            {
                foreach (var f in explicitFrames)
                {
                    var s = f as string;
                    if (!string.IsNullOrEmpty(s)) clip.Frames.Add(s);
                }
            }
            else
            {
                var dir = PetProtocol.GetString(entry, "dir");
                var prefix = PetProtocol.GetString(entry, "prefix");
                int count;
                if (!string.IsNullOrEmpty(dir) && !string.IsNullOrEmpty(prefix) && PetProtocol.TryGetInt(entry, "count", out count) && count > 1)
                {
                    var ext = PetProtocol.GetString(entry, "ext");
                    if (string.IsNullOrEmpty(ext))
                    {
                        var fileExt = !string.IsNullOrEmpty(clip.File) ? Path.GetExtension(clip.File).TrimStart('.') : "webp";
                        ext = string.IsNullOrEmpty(fileExt) ? "webp" : fileExt;
                    }
                    var pad = Math.Max(3, count.ToString(CultureInfo.InvariantCulture).Length);
                    for (int i = 1; i <= count; i++)
                    {
                        var idx = i.ToString(CultureInfo.InvariantCulture).PadLeft(pad, '0');
                        clip.Frames.Add(dir.TrimEnd('/', '\\') + "/" + prefix + "_" + idx + "." + ext);
                    }
                }
            }

            if (string.IsNullOrEmpty(clip.File) && clip.Frames.Count > 0) clip.File = clip.Frames[0];
            if (string.IsNullOrEmpty(clip.File)) return null;
            if (clip.Frames.Count == 0) clip.Frames.Add(clip.File);
            return clip;
        }

        private static Dictionary<string, List<string>> ParseVariantTable(Dictionary<string, object> raw, Dictionary<string, PetClip> validClips)
        {
            var res = new Dictionary<string, List<string>>(StringComparer.Ordinal);
            if (raw == null) return res;
            foreach (var kv in raw)
            {
                var items = PetProtocol.GetList(raw, kv.Key);
                if (items == null) continue;
                var list = new List<string>();
                foreach (var it in items)
                {
                    var name = it as string;
                    if (!string.IsNullOrEmpty(name) && validClips.ContainsKey(name) && !list.Contains(name))
                    {
                        list.Add(name);
                    }
                }
                if (list.Count > 0) res[kv.Key] = list;
            }
            return res;
        }

        private static void AddUnique(Dictionary<string, List<string>> dict, string key, string value)
        {
            List<string> list;
            if (!dict.TryGetValue(key, out list))
            {
                list = new List<string>();
                dict[key] = list;
            }
            if (!list.Contains(value)) list.Add(value);
        }

        private static string MakeRelativePath(string rootDir, string fullPath)
        {
            var rootUri = new Uri(rootDir.EndsWith("\\") ? rootDir : rootDir + "\\");
            var fileUri = new Uri(fullPath);
            return Uri.UnescapeDataString(rootUri.MakeRelativeUri(fileUri).ToString());
        }
    }

    internal sealed class PetNotice
    {
        public string Id;
        public string Project;
        public string State;
        public string Title;
        public string Detail;
        public string Action;
        public string SessionId;
        public int AgeMs;
    }

    internal sealed class PetSkinOption
    {
        public string Id;
        public string Name;
        public bool Builtin;
    }

    internal sealed class PetAssistantSessionItem
    {
        public string SessionId;
        public string Title;
        public bool Active;
        public bool Recent;
        public bool Busy;
    }

    internal sealed class PetAnimation
    {
        private const int MaxNotices = 3;
        private const int NoticeTtlMs = 30 * 60 * 1000;
        private const int RotateIntervalMs = 24000;

        private PetManifest _manifest;
        private readonly Random _rng = new Random();

        public string State { get; private set; }
        public string ClipName { get; private set; }
        public string BubbleMessage { get; private set; }
        public string BubbleDetail { get; private set; }
        public readonly List<PetNotice> Notices = new List<PetNotice>();
        public int AutoInteractMs = 10000;
        public double AutoInteractChance = 0.3;

        private string _stateMessage;
        private string _stateDetail;
        private string _pulseClip;
        private string _pulseMessage;
        private string _pulseResumeState;
        private int _pulseRemainingMs;
        private string _overlayClip;
        private string _overlayMessage;
        private int _overlayRemainingMs;

        private int _frameIndex;
        private int _frameDirection = 1;
        private int _frameElapsedMs;
        private int _rotateElapsedMs;
        private int _dwellMs;
        private readonly List<string> _droppedNoticeIds = new List<string>();
        private readonly Dictionary<string, List<string>> _bags = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        private string _pendingAutoAction;
        private string _pendingAutoClip;

        public PetAnimation(PetManifest manifest)
        {
            _manifest = manifest;
            State = "IDLE";
            ClipName = PickFromList("state:IDLE", manifest.VariantsForState("IDLE"), null);
            RefreshBubble();
        }

        public void ReplaceManifest(PetManifest next)
        {
            _manifest = next;
            _bags.Clear();
            _overlayRemainingMs = 0;
            _pulseRemainingMs = 0;
            _frameIndex = 0;
            _frameDirection = 1;
            _frameElapsedMs = 0;
            _rotateElapsedMs = 0;
            ClipName = PickFromList("state:" + State, _manifest.VariantsForState(State), null);
            RefreshBubble();
        }

        public PetClip CurrentClip
        {
            get
            {
                var c = _manifest.GetClip(ClipName);
                if (c != null) return c;
                var fallback = _manifest.VariantsForState("IDLE").FirstOrDefault();
                return _manifest.GetClip(fallback);
            }
        }

        public string CurrentFrameRelPath
        {
            get
            {
                var clip = CurrentClip;
                if (clip == null) return null;
                if (clip.Frames.Count == 0) return clip.File;
                var idx = Math.Max(0, Math.Min(_frameIndex, clip.Frames.Count - 1));
                return clip.Frames[idx];
            }
        }

        public string NextFrameRelPath
        {
            get
            {
                var clip = CurrentClip;
                if (clip == null || clip.Frames.Count <= 1) return null;
                var nextIdx = (_frameIndex + 1) % clip.Frames.Count;
                return clip.Frames[nextIdx];
            }
        }

        public void ApplyState(string state, string message, string detail)
        {
            var nextState = string.IsNullOrEmpty(state) ? "IDLE" : state;
            var changedState = nextState != State;
            State = nextState;
            _stateMessage = message;
            _stateDetail = detail;
            if (changedState)
            {
                _dwellMs = 0;
                _rotateElapsedMs = 0;
                if (_overlayRemainingMs <= 0 && _pulseRemainingMs <= 0)
                {
                    SwitchClip(PickFromList("state:" + State, _manifest.VariantsForState(State), ClipName));
                }
            }
            RefreshBubble();
        }

        public void ApplyPulse(string state, int ttlMs, string message, string resumeState)
        {
            var pulseState = string.IsNullOrEmpty(state) ? "SUCCESS" : state;
            _pulseClip = PickFromList("state:" + pulseState, _manifest.VariantsForState(pulseState), ClipName);
            _pulseMessage = message;
            _pulseResumeState = resumeState;
            _pulseRemainingMs = Math.Max(200, ttlMs);
            if (_overlayRemainingMs <= 0)
            {
                SwitchClip(_pulseClip);
            }
            RefreshBubble();
        }

        public void ApplyOverlay(string clip, string action, string message, int ttlMs)
        {
            string target = null;
            if (!string.IsNullOrEmpty(clip) && _manifest.GetClip(clip) != null)
            {
                target = clip;
            }
            else if (!string.IsNullOrEmpty(action))
            {
                var list = _manifest.VariantsForAction(action);
                if (list.Count > 0) target = PickFromList("action:" + action, list, ClipName);
            }
            if (string.IsNullOrEmpty(target))
            {
                target = PickFromList("state:" + State, _manifest.VariantsForState(State), ClipName);
            }
            _overlayClip = target;
            _overlayMessage = message;
            _overlayRemainingMs = Math.Max(200, ttlMs);
            SwitchClip(_overlayClip);
            RefreshBubble();
        }

        public bool ApplyNotice(string id, string project, string state, string title, string detail, string action, string sessionId)
        {
            if (string.IsNullOrEmpty(id)) return false;
            Notices.RemoveAll(n => n.Id == id);
            Notices.Insert(0, new PetNotice
            {
                Id = id,
                Project = string.IsNullOrEmpty(project) ? "会话" : project,
                State = string.IsNullOrEmpty(state) ? "SUCCESS" : state,
                Title = string.IsNullOrEmpty(title) ? "任务完成了" : title,
                Detail = detail ?? "",
                Action = action,
                SessionId = sessionId,
                AgeMs = 0
            });
            if (Notices.Count > MaxNotices)
            {
                for (int i = MaxNotices; i < Notices.Count; i++)
                {
                    _droppedNoticeIds.Add(Notices[i].Id);
                }
                Notices.RemoveRange(MaxNotices, Notices.Count - MaxNotices);
            }
            return true;
        }

        public bool ClearNotices(string id, string project)
        {
            var before = Notices.Count;
            if (!string.IsNullOrEmpty(id))
            {
                Notices.RemoveAll(n => n.Id == id);
            }
            else if (!string.IsNullOrEmpty(project))
            {
                Notices.RemoveAll(n => n.Project == project);
            }
            else
            {
                Notices.Clear();
            }
            return Notices.Count != before;
        }

        public List<string> TakeDroppedNoticeIds()
        {
            if (_droppedNoticeIds.Count == 0) return new List<string>();
            var copy = new List<string>(_droppedNoticeIds);
            _droppedNoticeIds.Clear();
            return copy;
        }

        public bool TakeAutoInteraction(out string action, out string clip)
        {
            action = _pendingAutoAction;
            clip = _pendingAutoClip;
            _pendingAutoAction = null;
            _pendingAutoClip = null;
            return !string.IsNullOrEmpty(action);
        }

        public void Advance(int elapsedMs, bool reducedMotion)
        {
            if (elapsedMs <= 0) return;

            // Expire notices
            if (Notices.Count > 0)
            {
                for (int i = Notices.Count - 1; i >= 0; i--)
                {
                    Notices[i].AgeMs += elapsedMs;
                    if (Notices[i].AgeMs > NoticeTtlMs)
                    {
                        _droppedNoticeIds.Add(Notices[i].Id);
                        Notices.RemoveAt(i);
                    }
                }
            }

            // Expire overlay
            if (_overlayRemainingMs > 0)
            {
                _overlayRemainingMs -= elapsedMs;
                if (_overlayRemainingMs <= 0)
                {
                    _overlayRemainingMs = 0;
                    _overlayClip = null;
                    _overlayMessage = null;
                    if (_pulseRemainingMs > 0 && !string.IsNullOrEmpty(_pulseClip))
                    {
                        SwitchClip(_pulseClip);
                    }
                    else
                    {
                        SwitchClip(PickFromList("state:" + State, _manifest.VariantsForState(State), ClipName));
                    }
                    RefreshBubble();
                }
            }

            // Expire pulse
            if (_pulseRemainingMs > 0)
            {
                _pulseRemainingMs -= elapsedMs;
                if (_pulseRemainingMs <= 0)
                {
                    _pulseRemainingMs = 0;
                    _pulseClip = null;
                    _pulseMessage = null;
                    if (!string.IsNullOrEmpty(_pulseResumeState))
                    {
                        State = _pulseResumeState;
                        _pulseResumeState = null;
                    }
                    if (_overlayRemainingMs <= 0)
                    {
                        SwitchClip(PickFromList("state:" + State, _manifest.VariantsForState(State), ClipName));
                    }
                    RefreshBubble();
                }
            }

            // Rotate clip or auto-interact while in steady state
            if (_overlayRemainingMs <= 0 && _pulseRemainingMs <= 0)
            {
                _dwellMs += elapsedMs;
                _rotateElapsedMs += elapsedMs;
                if (_rotateElapsedMs >= RotateIntervalMs)
                {
                    _rotateElapsedMs = 0;
                    var variants = _manifest.VariantsForState(State);
                    if (variants.Count > 1)
                    {
                        SwitchClip(PickFromList("state:" + State, variants, ClipName));
                    }
                }
                if (AutoInteractMs > 0 && State == "IDLE" && _dwellMs >= AutoInteractMs)
                {
                    _dwellMs = 0;
                    if (_rng.NextDouble() < AutoInteractChance)
                    {
                        var all = _manifest.EnabledClipNames();
                        if (all.Count > 0)
                        {
                            var picked = PickFromList("all", all, ClipName);
                            var matchedAction = FindActionForClip(picked);
                            _pendingAutoAction = matchedAction ?? "auto";
                            _pendingAutoClip = picked;
                        }
                    }
                }
            }

            // Advance frame
            var clip = CurrentClip;
            if (!reducedMotion && clip != null && clip.Frames.Count > 1)
            {
                _frameElapsedMs += elapsedMs;
                var frameMs = Math.Max(16, clip.FrameMs);
                while (_frameElapsedMs >= frameMs)
                {
                    _frameElapsedMs -= frameMs;
                    StepFrame(clip);
                }
            }
        }

        private string FindActionForClip(string clipName)
        {
            if (string.IsNullOrEmpty(clipName)) return null;
            foreach (var action in new[] { "pat", "poke", "feed", "praise" })
            {
                List<string> list;
                if (_manifest.Actions.TryGetValue(action, out list) && list.Contains(clipName))
                {
                    return action;
                }
            }
            return null;
        }

        private void StepFrame(PetClip clip)
        {
            var count = clip.Frames.Count;
            if (count <= 1) { _frameIndex = 0; return; }
            if (clip.LoopMode == "once")
            {
                if (_frameIndex < count - 1) _frameIndex++;
            }
            else if (clip.LoopMode == "pingpong")
            {
                _frameIndex += _frameDirection;
                if (_frameIndex >= count - 1) { _frameIndex = count - 1; _frameDirection = -1; }
                else if (_frameIndex <= 0) { _frameIndex = 0; _frameDirection = 1; }
            }
            else
            {
                _frameIndex = (_frameIndex + 1) % count;
            }
        }

        private void SwitchClip(string nextClip)
        {
            if (string.IsNullOrEmpty(nextClip)) return;
            if (nextClip == ClipName && _frameIndex > 0) return;
            ClipName = nextClip;
            _frameIndex = 0;
            _frameDirection = 1;
            _frameElapsedMs = 0;
        }

        private void RefreshBubble()
        {
            if (_overlayRemainingMs > 0 && !string.IsNullOrEmpty(_overlayMessage))
            {
                BubbleMessage = _overlayMessage;
                BubbleDetail = null;
            }
            else if (_pulseRemainingMs > 0 && !string.IsNullOrEmpty(_pulseMessage))
            {
                BubbleMessage = _pulseMessage;
                BubbleDetail = _stateDetail;
            }
            else
            {
                BubbleMessage = _stateMessage;
                BubbleDetail = _stateDetail;
            }
        }

        private string PickFromList(string bagKey, List<string> candidates, string avoid)
        {
            if (candidates == null || candidates.Count == 0) return "";
            if (candidates.Count == 1) return candidates[0];
            List<string> bag;
            if (!_bags.TryGetValue(bagKey, out bag) || bag == null)
            {
                bag = new List<string>();
                _bags[bagKey] = bag;
            }
            var validSet = new HashSet<string>(candidates, StringComparer.Ordinal);
            bag.RemoveAll(item => !validSet.Contains(item));
            if (bag.Count == 0) bag.AddRange(candidates);

            var eligible = new List<int>();
            for (int i = 0; i < bag.Count; i++)
            {
                if (bag[i] != avoid) eligible.Add(i);
            }
            if (eligible.Count == 0)
            {
                for (int i = 0; i < bag.Count; i++) eligible.Add(i);
            }

            double total = 0;
            foreach (var idx in eligible)
            {
                var c = _manifest.GetClip(bag[idx]);
                total += Math.Max(0.01, c != null ? c.Weight : 1.0);
            }
            double target = _rng.NextDouble() * total;
            int pickedIdx = eligible[eligible.Count - 1];
            double acc = 0;
            foreach (var idx in eligible)
            {
                var c = _manifest.GetClip(bag[idx]);
                acc += Math.Max(0.01, c != null ? c.Weight : 1.0);
                if (target < acc) { pickedIdx = idx; break; }
            }
            var chosen = bag[pickedIdx];
            bag.RemoveAt(pickedIdx);
            return chosen;
        }
    }

    internal static class WinHostActivator
    {
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESSENTRY32
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll")]
        private static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll")]
        private static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private const uint TH32CS_SNAPPROCESS = 0x00000002;
        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int ASFW_ANY = -1;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

        public static bool ActivateParentHost()
        {
            try
            {
                var parentMap = BuildParentMap();
                var curPid = (uint)Process.GetCurrentProcess().Id;
                var candidatePids = new List<uint>();
                var walk = curPid;
                for (int i = 0; i < 6; i++)
                {
                    uint parent;
                    if (!parentMap.TryGetValue(walk, out parent) || parent == 0 || parent == walk) break;
                    candidatePids.Add(parent);
                    walk = parent;
                }
                foreach (var pid in candidatePids)
                {
                    var hwnd = FindMainWindowForPid(pid);
                    if (hwnd != IntPtr.Zero)
                    {
                        BringToFront(hwnd, pid);
                        return true;
                    }
                }
                // Fallback: look for SciVerse / DeepSeek Harness desktop window
                foreach (var proc in Process.GetProcesses())
                {
                    try
                    {
                        var name = proc.ProcessName ?? "";
                        if (name.IndexOf("sciverse", StringComparison.OrdinalIgnoreCase) >= 0
                            || name.IndexOf("星河启智", StringComparison.OrdinalIgnoreCase) >= 0
                            || name.IndexOf("deepseek", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            var hwnd = proc.MainWindowHandle != IntPtr.Zero
                                ? proc.MainWindowHandle
                                : FindMainWindowForPid((uint)proc.Id);
                            if (hwnd != IntPtr.Zero)
                            {
                                BringToFront(hwnd, (uint)proc.Id);
                                return true;
                            }
                        }
                    }
                    catch { }
                }
            }
            catch
            {
                // best effort
            }
            return false;
        }

        private static void BringToFront(IntPtr hwnd, uint targetPid)
        {
            if (targetPid > 0) AllowSetForegroundWindow((int)targetPid);
            AllowSetForegroundWindow(ASFW_ANY);

            var curTid = GetCurrentThreadId();
            var fgHwnd = GetForegroundWindow();
            uint fgPid;
            var fgTid = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, out fgPid) : 0;
            uint targetWinPid;
            var targetTid = GetWindowThreadProcessId(hwnd, out targetWinPid);

            var attachedFg = false;
            var attachedTarget = false;
            try
            {
                if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
                if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);

                if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
                else ShowWindow(hwnd, SW_SHOW);

                // Briefly lift Z-order to TOPMOST then restore NOTOPMOST so Windows 10/11
                // reliably surfaces the host window above other apps even under foreground lock.
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
                SwitchToThisWindow(hwnd, true);
            }
            finally
            {
                if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
                if (attachedFg) AttachThreadInput(curTid, fgTid, false);
            }
        }

        private static IntPtr FindMainWindowForPid(uint targetPid)
        {
            try
            {
                using (var proc = Process.GetProcessById((int)targetPid))
                {
                    if (proc.MainWindowHandle != IntPtr.Zero) return proc.MainWindowHandle;
                }
            }
            catch { }

            IntPtr visibleBest = IntPtr.Zero;
            IntPtr visibleAny = IntPtr.Zero;
            IntPtr hiddenBest = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == targetPid)
                {
                    var ex = GetWindowLong(hWnd, GWL_EXSTYLE);
                    var isTool = (ex & WS_EX_TOOLWINDOW) != 0;
                    var titleLen = GetWindowTextLength(hWnd);
                    var clsBuf = new StringBuilder(64);
                    GetClassName(hWnd, clsBuf, clsBuf.Capacity);
                    var cls = clsBuf.ToString();
                    var isAppWindow = cls == "Chrome_WidgetWin_1" || (!isTool && titleLen > 0);
                    if (IsWindowVisible(hWnd))
                    {
                        if (isAppWindow && visibleBest == IntPtr.Zero) visibleBest = hWnd;
                        else if (!isTool && visibleAny == IntPtr.Zero) visibleAny = hWnd;
                    }
                    else if (cls == "Chrome_WidgetWin_1" && titleLen > 0 && hiddenBest == IntPtr.Zero)
                    {
                        hiddenBest = hWnd;
                    }
                }
                return true;
            }, IntPtr.Zero);
            if (visibleBest != IntPtr.Zero) return visibleBest;
            if (visibleAny != IntPtr.Zero) return visibleAny;
            return hiddenBest;
        }

        private static Dictionary<uint, uint> BuildParentMap()
        {
            var map = new Dictionary<uint, uint>();
            var snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
            try
            {
                var pe = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
                if (Process32First(snap, ref pe))
                {
                    do
                    {
                        map[pe.th32ProcessID] = pe.th32ParentProcessID;
                    } while (Process32Next(snap, ref pe));
                }
            }
            finally
            {
                CloseHandle(snap);
            }
            return map;
        }
    }

    internal sealed class FrameCache
    {
        private const int MaxEntries = 96;
        private readonly Dictionary<string, BitmapSource> _cache = new Dictionary<string, BitmapSource>(StringComparer.Ordinal);
        private readonly LinkedList<string> _lru = new LinkedList<string>();

        public BitmapSource Get(string rootDir, string relPath)
        {
            if (string.IsNullOrEmpty(rootDir) || string.IsNullOrEmpty(relPath)) return null;
            var full = Path.GetFullPath(Path.Combine(rootDir, relPath.Replace('/', Path.DirectorySeparatorChar)));
            BitmapSource cached;
            if (_cache.TryGetValue(full, out cached)) return cached;
            if (!File.Exists(full)) return null;
            try
            {
                using (var fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    var decoder = BitmapDecoder.Create(fs, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                    if (decoder.Frames.Count == 0) return null;
                    var frame = decoder.Frames[0];
                    if (frame.CanFreeze) frame.Freeze();
                    _cache[full] = frame;
                    _lru.AddLast(full);
                    while (_lru.Count > MaxEntries)
                    {
                        var oldest = _lru.First.Value;
                        _lru.RemoveFirst();
                        _cache.Remove(oldest);
                    }
                    return frame;
                }
            }
            catch
            {
                return null;
            }
        }

        public void Purge()
        {
            _cache.Clear();
            _lru.Clear();
        }
    }

    internal sealed class PetHeadlessRunner
    {
        private PetManifest _manifest;
        private readonly PetAnimation _animation;
        private readonly string _builtinManifestPath;
        private double _scale;
        private bool _bubbleEnabled;
        private string _currentSkinId;

        public PetHeadlessRunner(PetManifest manifest, PetLayoutStore layout, string builtinManifestPath)
        {
            _manifest = manifest;
            _animation = new PetAnimation(manifest);
            _builtinManifestPath = builtinManifestPath;
            _currentSkinId = manifest.Id == "pack" ? "builtin" : manifest.Id;
            var saved = layout.Load();
            _scale = PetConfigRules.ClampScale(saved != null && saved.Scale.HasValue
                ? saved.Scale.Value
                : (manifest.DefaultScale.HasValue ? manifest.DefaultScale.Value : PetConfigRules.DefaultScale));
            _bubbleEnabled = saved != null && saved.BubbleEnabled.HasValue ? saved.BubbleEnabled.Value : true;
        }

        public void Run()
        {
            PetProtocol.Write(new Dictionary<string, object> { { "kind", "ready" } });
            using (var reader = PetProtocol.OpenStdinReader())
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    var msg = PetProtocol.Decode(line);
                    if (msg == null)
                    {
                        PetProtocol.Write(new Dictionary<string, object> { { "kind", "error" }, { "message", "invalid json" } });
                        continue;
                    }
                    if (!Apply(msg)) return;
                }
            }
        }

        private bool Apply(Dictionary<string, object> msg)
        {
            var kind = PetProtocol.GetString(msg, "kind") ?? "";
            int iv;
            double dv;
            bool bv;
            switch (kind)
            {
                case "hello":
                    break;
                case "skin":
                    ApplySkin(msg);
                    break;
                case "skins":
                    var active = PetProtocol.GetString(msg, "active");
                    if (!string.IsNullOrEmpty(active)) _currentSkinId = active;
                    break;
                case "state":
                    _animation.ApplyState(
                        PetProtocol.GetString(msg, "state") ?? "IDLE",
                        PetProtocol.GetString(msg, "message"),
                        PetProtocol.GetString(msg, "detail"));
                    break;
                case "pulse":
                    PetProtocol.TryGetInt(msg, "ttlMs", out iv);
                    _animation.ApplyPulse(
                        PetProtocol.GetString(msg, "state") ?? "SUCCESS",
                        iv > 0 ? iv : 2000,
                        PetProtocol.GetString(msg, "message"),
                        PetProtocol.GetString(msg, "resumeState"));
                    break;
                case "overlay":
                    PetProtocol.TryGetInt(msg, "ttlMs", out iv);
                    _animation.ApplyOverlay(
                        PetProtocol.GetString(msg, "clip"),
                        PetProtocol.GetString(msg, "action"),
                        PetProtocol.GetString(msg, "message"),
                        iv > 0 ? iv : 2000);
                    break;
                case "notice":
                    _animation.ApplyNotice(
                        PetProtocol.GetString(msg, "id") ?? "",
                        PetProtocol.GetString(msg, "project") ?? "会话",
                        PetProtocol.GetString(msg, "state") ?? "SUCCESS",
                        PetProtocol.GetString(msg, "title") ?? "任务完成了",
                        PetProtocol.GetString(msg, "detail") ?? "",
                        PetProtocol.GetString(msg, "action"),
                        PetProtocol.GetString(msg, "sessionId"));
                    break;
                case "notice-clear":
                    _animation.ClearNotices(
                        PetProtocol.GetString(msg, "id"),
                        PetProtocol.GetString(msg, "project"));
                    break;
                case "sessions":
                    break;
                case "config":
                    if (PetProtocol.TryGetDouble(msg, "scale", out dv)) _scale = PetConfigRules.ClampScale(dv);
                    if (PetProtocol.TryGetBool(msg, "bubbleEnabled", out bv)) _bubbleEnabled = bv;
                    break;
                case "command":
                    break;
                case "ping":
                    PetProtocol.Write(new Dictionary<string, object> { { "kind", "pong" } });
                    break;
                case "shutdown":
                    PetProtocol.Write(new Dictionary<string, object> { { "kind", "closed" }, { "reason", "host" } });
                    return false;
                default:
                    PetProtocol.Write(new Dictionary<string, object> { { "kind", "error" }, { "message", "unknown kind: " + kind } });
                    break;
            }
            return true;
        }

        private void ApplySkin(Dictionary<string, object> msg)
        {
            var requestedId = PetProtocol.GetString(msg, "id") ?? "builtin";
            var fallback = PetProtocol.GetString(msg, "fallbackManifestPath") ?? _builtinManifestPath;
            var target = PetProtocol.GetString(msg, "manifestPath");
            if (string.IsNullOrEmpty(target)) return;
            try
            {
                var loaded = PetManifest.Load(target, fallback);
                _manifest = loaded;
                _animation.ReplaceManifest(loaded);
                _currentSkinId = requestedId;
                return;
            }
            catch { }
            if (!string.IsNullOrEmpty(fallback))
            {
                try
                {
                    var fb = PetManifest.Load(fallback, null);
                    _manifest = fb;
                    _animation.ReplaceManifest(fb);
                    _currentSkinId = "builtin";
                }
                catch { }
            }
        }
    }

    internal sealed class PetWindowApp : Window
    {
        private PetManifest _manifest;
        private readonly PetAnimation _animation;
        private readonly FrameCache _frames = new FrameCache();
        private readonly PetLayoutStore _layout;
        private readonly string _builtinManifestPath;

        private string _hostLabel = "桌面宠物";
        private double _scale;
        private bool _scaleCustomizedByUser;
        private bool _bubbleEnabled = true;
        private string _bubbleTheme = "light";
        private bool _reducedMotion;
        private bool _soundEnabled;
        private bool _autoInteract = true;
        private int _autoInteractSeconds = 10;
        private string _currentSkinId;
        private readonly List<PetSkinOption> _availableSkins = new List<PetSkinOption>();
        private readonly List<PetAssistantSessionItem> _sessions = new List<PetAssistantSessionItem>();

        private readonly StackPanel _rootStack;
        private readonly StackPanel _noticeStack;
        private readonly Border _bubbleBorder;
        private readonly TextBlock _bubbleTitle;
        private readonly TextBlock _bubbleDetail;
        private readonly Border _petHost;
        private readonly Image _petImage;

        private readonly DispatcherTimer _tickTimer;
        private readonly Stopwatch _clock = Stopwatch.StartNew();
        private long _lastTickMs;
        private bool _hiddenByRequest;
        private bool _sessionLocked;
        private bool _shuttingDown;

        private bool _isPointerDown;
        private bool _isDragging;
        private Point _dragStartScreen;
        private double _dragStartLeft;
        private double _dragStartTop;
        private Point _lastClickLocal;
        private string _lastClickZone = "body";
        private DispatcherTimer _singleClickTimer;

        private string _lastFrameKey;
        private string _lastBubbleSig;
        private string _lastNoticeSig;

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;

        public PetWindowApp(PetManifest manifest, PetLayoutStore layout, string builtinManifestPath)
        {
            _manifest = manifest;
            _animation = new PetAnimation(manifest);
            _layout = layout;
            _builtinManifestPath = builtinManifestPath;
            _currentSkinId = manifest.Id == "pack" ? "builtin" : manifest.Id;

            var saved = _layout.Load();
            if (saved != null && saved.Scale.HasValue)
            {
                _scale = saved.Scale.Value;
                _scaleCustomizedByUser = true;
            }
            else
            {
                _scale = PetConfigRules.ClampScale(manifest.DefaultScale.HasValue ? manifest.DefaultScale.Value : PetConfigRules.DefaultScale);
            }
            if (saved != null && saved.BubbleEnabled.HasValue) _bubbleEnabled = saved.BubbleEnabled.Value;
            if (saved != null && (saved.BubbleTheme == "dark" || saved.BubbleTheme == "light")) _bubbleTheme = saved.BubbleTheme;
            if (saved != null && saved.ReducedMotion.HasValue) _reducedMotion = saved.ReducedMotion.Value;
            if (saved != null && saved.SoundEnabled.HasValue) _soundEnabled = saved.SoundEnabled.Value;

            Title = "DSH小助手";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.NoResize;
            SizeToContent = SizeToContent.WidthAndHeight;
            UseLayoutRounding = true;

            _noticeStack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(6, 4, 6, 0)
            };

            _bubbleTitle = new TextBlock
            {
                TextWrapping = TextWrapping.Wrap,
                FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI, sans-serif"),
                FontWeight = FontWeights.SemiBold,
                TextAlignment = TextAlignment.Left
            };
            _bubbleDetail = new TextBlock
            {
                TextWrapping = TextWrapping.Wrap,
                FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI, sans-serif"),
                Margin = new Thickness(0, 2, 0, 0),
                TextAlignment = TextAlignment.Left
            };
            var bubbleInner = new StackPanel { Orientation = Orientation.Vertical };
            bubbleInner.Children.Add(_bubbleTitle);
            bubbleInner.Children.Add(_bubbleDetail);

            _bubbleBorder = new Border
            {
                Child = bubbleInner,
                BorderThickness = new Thickness(1),
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(6, 6, 6, 4),
                Visibility = Visibility.Collapsed,
                Cursor = Cursors.Hand,
                Effect = new DropShadowEffect
                {
                    Color = Colors.Black,
                    BlurRadius = 10,
                    ShadowDepth = 2,
                    Opacity = 0.18
                }
            };
            _bubbleBorder.MouseLeftButtonDown += OnBubbleMouseDown;

            _petImage = new Image
            {
                Stretch = Stretch.Uniform,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Bottom,
                Cursor = Cursors.Hand
            };
            _petHost = new Border
            {
                Background = Brushes.Transparent,
                HorizontalAlignment = HorizontalAlignment.Center,
                Child = _petImage
            };
            _petHost.MouseLeftButtonDown += OnPetMouseDown;
            _petHost.MouseMove += OnPetMouseMove;
            _petHost.MouseLeftButtonUp += OnPetMouseUp;
            _petHost.MouseRightButtonUp += OnPetRightClick;

            _rootStack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                VerticalAlignment = VerticalAlignment.Bottom,
                HorizontalAlignment = HorizontalAlignment.Center
            };
            _rootStack.Children.Add(_noticeStack);
            _rootStack.Children.Add(_bubbleBorder);
            _rootStack.Children.Add(_petHost);
            Content = _rootStack;

            SourceInitialized += OnSourceInitialized;
            Loaded += delegate
            {
                ApplyVisualMetrics();
                RefreshAllViews(true);
                PositionInitial(saved);
                _lastTickMs = _clock.ElapsedMilliseconds;
                _tickTimer.Start();
                StartStdinThread();
                PetProtocol.Write(new Dictionary<string, object> { { "kind", "ready" } });
            };
            Closed += delegate
            {
                _tickTimer.Stop();
                if (!_shuttingDown)
                {
                    PetProtocol.Write(new Dictionary<string, object> { { "kind", "closed" }, { "reason", "user" } });
                }
            };

            SystemEvents.SessionSwitch += OnSessionSwitch;

            _tickTimer = new DispatcherTimer(DispatcherPriority.Render);
            _tickTimer.Interval = TimeSpan.FromMilliseconds(24);
            _tickTimer.Tick += OnTick;
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            try
            {
                var hwnd = new WindowInteropHelper(this).Handle;
                var ex = GetWindowLong(hwnd, GWL_EXSTYLE);
                SetWindowLong(hwnd, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW);
            }
            catch { }
        }

        private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            if (e.Reason == SessionSwitchReason.SessionLock) _sessionLocked = true;
            else if (e.Reason == SessionSwitchReason.SessionUnlock)
            {
                _sessionLocked = false;
                _lastTickMs = _clock.ElapsedMilliseconds;
            }
        }

        private void PositionInitial(PetLayoutSnapshot saved)
        {
            UpdateLayout();
            var wa = SystemParameters.WorkArea;
            var w = ActualWidth > 10 ? ActualWidth : 220;
            var h = ActualHeight > 10 ? ActualHeight : 140;
            if (saved != null && saved.X.HasValue && saved.Y.HasValue)
            {
                Left = Math.Max(wa.Left - w * 0.5, Math.Min(wa.Right - 40, saved.X.Value));
                Top = Math.Max(wa.Top, Math.Min(wa.Bottom - 40, saved.Y.Value));
            }
            else
            {
                Left = Math.Max(wa.Left, wa.Right - w - 24);
                Top = Math.Max(wa.Top, wa.Bottom - h - 24);
            }
        }

        private void ResetToHomePosition()
        {
            UpdateLayout();
            var wa = SystemParameters.WorkArea;
            var w = ActualWidth > 10 ? ActualWidth : 220;
            var h = ActualHeight > 10 ? ActualHeight : 140;
            Left = Math.Max(wa.Left, wa.Right - w - 24);
            Top = Math.Max(wa.Top, wa.Bottom - h - 24);
            PersistLayout();
        }

        private void AnchorBottomDuring(Action mutate)
        {
            var prevBottom = Top + ActualHeight;
            var prevCenterX = Left + ActualWidth / 2.0;
            var hasPos = ActualHeight > 1 && ActualWidth > 1 && !double.IsNaN(Top) && !double.IsNaN(Left);
            mutate();
            UpdateLayout();
            if (hasPos && ActualHeight > 1 && ActualWidth > 1)
            {
                var wa = SystemParameters.WorkArea;
                var nextTop = prevBottom - ActualHeight;
                var nextLeft = prevCenterX - ActualWidth / 2.0;
                Top = Math.Max(wa.Top, Math.Min(wa.Bottom - ActualHeight, nextTop));
                Left = Math.Max(wa.Left, Math.Min(wa.Right - ActualWidth, nextLeft));
            }
        }

        private void StartStdinThread()
        {
            var thread = new Thread(delegate()
            {
                try
                {
                    using (var reader = PetProtocol.OpenStdinReader())
                    {
                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            if (string.IsNullOrWhiteSpace(line)) continue;
                            var msg = PetProtocol.Decode(line);
                            if (msg == null)
                            {
                                PetProtocol.Write(new Dictionary<string, object> { { "kind", "error" }, { "message", "invalid json" } });
                                continue;
                            }
                            var kind = PetProtocol.GetString(msg, "kind") ?? "";
                            if (kind == "ping")
                            {
                                PetProtocol.Write(new Dictionary<string, object> { { "kind", "pong" } });
                                continue;
                            }
                            if (kind == "shutdown")
                            {
                                _shuttingDown = true;
                                PetProtocol.Write(new Dictionary<string, object> { { "kind", "closed" }, { "reason", "host-shutdown" } });
                                Dispatcher.BeginInvoke(new Action(delegate()
                                {
                                    try { Close(); } catch { }
                                    try { Application.Current.Shutdown(0); } catch { }
                                }));
                                return;
                            }
                            var captured = msg;
                            Dispatcher.BeginInvoke(new Action(delegate()
                            {
                                ApplyMessage(captured);
                            }));
                        }
                    }
                }
                catch { }
                // stdin closed -> exit cleanly
                _shuttingDown = true;
                Dispatcher.BeginInvoke(new Action(delegate()
                {
                    try { Close(); } catch { }
                    try { Application.Current.Shutdown(0); } catch { }
                }));
            });
            thread.IsBackground = true;
            thread.Name = "dsh-assistant-stdin";
            thread.Start();
        }

        private void ApplyMessage(Dictionary<string, object> msg)
        {
            var kind = PetProtocol.GetString(msg, "kind") ?? "";
            int iv;
            switch (kind)
            {
                case "hello":
                    var label = PetProtocol.GetString(msg, "label");
                    if (!string.IsNullOrEmpty(label)) _hostLabel = label;
                    break;
                case "state":
                    var st = PetProtocol.GetString(msg, "state") ?? "IDLE";
                    _animation.ApplyState(st, PetProtocol.GetString(msg, "message"), PetProtocol.GetString(msg, "detail"));
                    if (_soundEnabled && st == "ERROR") SystemSounds.Beep.Play();
                    break;
                case "pulse":
                    var pst = PetProtocol.GetString(msg, "state") ?? "SUCCESS";
                    PetProtocol.TryGetInt(msg, "ttlMs", out iv);
                    _animation.ApplyPulse(pst, iv > 0 ? iv : 2000, PetProtocol.GetString(msg, "message"), PetProtocol.GetString(msg, "resumeState"));
                    if (_soundEnabled && (pst == "ERROR" || pst == "SUCCESS")) SystemSounds.Beep.Play();
                    break;
                case "overlay":
                    PetProtocol.TryGetInt(msg, "ttlMs", out iv);
                    _animation.ApplyOverlay(
                        PetProtocol.GetString(msg, "clip"),
                        PetProtocol.GetString(msg, "action"),
                        PetProtocol.GetString(msg, "message"),
                        iv > 0 ? iv : 2000);
                    break;
                case "notice":
                    _animation.ApplyNotice(
                        PetProtocol.GetString(msg, "id") ?? "",
                        PetProtocol.GetString(msg, "project") ?? "会话",
                        PetProtocol.GetString(msg, "state") ?? "SUCCESS",
                        PetProtocol.GetString(msg, "title") ?? "任务完成了",
                        PetProtocol.GetString(msg, "detail") ?? "",
                        PetProtocol.GetString(msg, "action"),
                        PetProtocol.GetString(msg, "sessionId"));
                    break;
                case "notice-clear":
                    _animation.ClearNotices(PetProtocol.GetString(msg, "id"), PetProtocol.GetString(msg, "project"));
                    break;
                case "sessions":
                    ParseSessions(msg);
                    break;
                case "skin":
                    ApplySkin(msg);
                    break;
                case "skins":
                    ParseSkins(msg);
                    break;
                case "config":
                    ApplyConfig(msg);
                    break;
                case "command":
                    HandleCommand(PetProtocol.GetString(msg, "action") ?? "");
                    break;
                default:
                    break;
            }
            RefreshAllViews(false);
        }

        private void ApplyConfig(Dictionary<string, object> msg)
        {
            double dv;
            bool bv;
            if (PetProtocol.TryGetDouble(msg, "scale", out dv))
            {
                _scale = PetConfigRules.ClampScale(dv);
                _scaleCustomizedByUser = true;
            }
            if (PetProtocol.TryGetBool(msg, "bubbleEnabled", out bv)) _bubbleEnabled = bv;
            if (PetProtocol.TryGetBool(msg, "reducedMotion", out bv))
            {
                _reducedMotion = bv;
                if (bv) _frames.Purge();
            }
            if (PetProtocol.TryGetBool(msg, "soundEnabled", out bv)) _soundEnabled = bv;
            var theme = PetProtocol.GetString(msg, "bubbleTheme");
            if (theme == "light" || theme == "dark") _bubbleTheme = theme;
            if (PetProtocol.TryGetBool(msg, "autoInteract", out bv)) _autoInteract = bv;
            if (PetProtocol.TryGetDouble(msg, "autoInteractSeconds", out dv)) _autoInteractSeconds = PetConfigRules.ClampAutoInteractSeconds(dv);
            _animation.AutoInteractMs = _autoInteract ? _autoInteractSeconds * 1000 : 0;

            AnchorBottomDuring(delegate()
            {
                ApplyVisualMetrics();
                RefreshAllViews(true);
            });
            PersistLayout();
        }

        private void ApplySkin(Dictionary<string, object> msg)
        {
            var requestedId = PetProtocol.GetString(msg, "id") ?? "builtin";
            var fallback = PetProtocol.GetString(msg, "fallbackManifestPath") ?? _builtinManifestPath;
            var target = PetProtocol.GetString(msg, "manifestPath");
            if (string.IsNullOrEmpty(target)) return;
            PetManifest loaded = null;
            string effectiveId = requestedId;
            try
            {
                loaded = PetManifest.Load(target, fallback);
            }
            catch
            {
                if (!string.IsNullOrEmpty(fallback))
                {
                    try
                    {
                        loaded = PetManifest.Load(fallback, null);
                        effectiveId = "builtin";
                    }
                    catch { loaded = null; }
                }
            }
            if (loaded == null) return;
            _manifest = loaded;
            _currentSkinId = effectiveId;
            if (!_scaleCustomizedByUser && loaded.DefaultScale.HasValue)
            {
                _scale = loaded.DefaultScale.Value;
            }
            _frames.Purge();
            _animation.ReplaceManifest(loaded);
            AnchorBottomDuring(delegate()
            {
                ApplyVisualMetrics();
                RefreshAllViews(true);
            });
        }

        private void ParseSkins(Dictionary<string, object> msg)
        {
            var raw = PetProtocol.GetList(msg, "skins");
            if (raw != null)
            {
                var next = new List<PetSkinOption>();
                var seen = new HashSet<string>(StringComparer.Ordinal);
                foreach (var obj in raw)
                {
                    var d = obj as Dictionary<string, object>;
                    if (d == null) continue;
                    var id = PetProtocol.GetString(d, "id");
                    if (string.IsNullOrEmpty(id) || seen.Contains(id)) continue;
                    seen.Add(id);
                    bool b;
                    PetProtocol.TryGetBool(d, "builtin", out b);
                    next.Add(new PetSkinOption
                    {
                        Id = id,
                        Name = PetProtocol.GetString(d, "name") ?? id,
                        Builtin = b || id == "builtin"
                    });
                }
                if (next.Count > 0)
                {
                    _availableSkins.Clear();
                    _availableSkins.AddRange(next);
                }
            }
            var active = PetProtocol.GetString(msg, "active");
            if (!string.IsNullOrEmpty(active)) _currentSkinId = active;
        }

        private void ParseSessions(Dictionary<string, object> msg)
        {
            var raw = PetProtocol.GetList(msg, "sessions");
            if (raw == null) return;
            _sessions.Clear();
            foreach (var obj in raw)
            {
                var d = obj as Dictionary<string, object>;
                if (d == null) continue;
                var sid = PetProtocol.GetString(d, "sessionId");
                if (string.IsNullOrEmpty(sid)) continue;
                bool active, recent, busy;
                PetProtocol.TryGetBool(d, "active", out active);
                PetProtocol.TryGetBool(d, "recent", out recent);
                PetProtocol.TryGetBool(d, "busy", out busy);
                _sessions.Add(new PetAssistantSessionItem
                {
                    SessionId = sid,
                    Title = PetProtocol.GetString(d, "title") ?? "小助理",
                    Active = active,
                    Recent = recent,
                    Busy = busy
                });
            }
        }

        private void HandleCommand(string action)
        {
            switch (action)
            {
                case "home":
                case "reset-position":
                    if (_hiddenByRequest) { _hiddenByRequest = false; Show(); }
                    ResetToHomePosition();
                    break;
                case "hide":
                    _hiddenByRequest = true;
                    Hide();
                    break;
                case "show":
                    _hiddenByRequest = false;
                    Show();
                    _lastTickMs = _clock.ElapsedMilliseconds;
                    break;
                case "where":
                    PetProtocol.Write(new Dictionary<string, object>
                    {
                        { "kind", "interaction" },
                        { "source", "probe" },
                        { "action", "where" },
                        { "position", new Dictionary<string, object>
                            {
                                { "x", Math.Round(Left, 1) },
                                { "y", Math.Round(Top, 1) },
                                { "scale", _scale },
                                { "skin", _currentSkinId },
                                { "clip", _animation.ClipName },
                                { "bubbleEnabled", _bubbleEnabled },
                                { "bubbleTheme", _bubbleTheme },
                                { "noticeCount", _animation.Notices.Count },
                                { "windowWidth", Math.Round(ActualWidth, 1) },
                                { "windowHeight", Math.Round(ActualHeight, 1) }
                            }
                        }
                    });
                    break;
            }
        }

        private void OnTick(object sender, EventArgs e)
        {
            if (_hiddenByRequest || _sessionLocked || _shuttingDown) return;
            var now = _clock.ElapsedMilliseconds;
            var elapsed = (int)Math.Max(0, Math.Min(250, now - _lastTickMs));
            _lastTickMs = now;
            if (elapsed <= 0) return;

            _animation.Advance(elapsed, _reducedMotion);

            string autoAction;
            string autoClip;
            if (_animation.TakeAutoInteraction(out autoAction, out autoClip) && IsVisible)
            {
                var payload = new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "auto" },
                    { "action", autoAction }
                };
                if (!string.IsNullOrEmpty(autoClip)) payload["clip"] = autoClip;
                PetProtocol.Write(payload);
            }

            var dropped = _animation.TakeDroppedNoticeIds();
            if (dropped.Count > 0)
            {
                PetProtocol.Write(new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "notice" },
                    { "action", "notice-dropped" },
                    { "ids", dropped.ToArray() }
                });
            }

            RefreshAllViews(false);
        }

        private double BubbleScale { get { return Math.Min(1.0, _scale * 1.5); } }

        private void ApplyVisualMetrics()
        {
            var bs = BubbleScale;
            var isDark = _bubbleTheme == "dark";
            _bubbleBorder.Background = new SolidColorBrush(isDark ? Color.FromArgb(236, 24, 26, 32) : Color.FromArgb(242, 255, 255, 255));
            _bubbleBorder.BorderBrush = new SolidColorBrush(isDark ? Color.FromArgb(52, 255, 255, 255) : Color.FromArgb(30, 0, 0, 0));
            _bubbleBorder.CornerRadius = new CornerRadius(Math.Max(8, 11 * bs));
            var pad = Math.Max(7, 10 * bs);
            _bubbleBorder.Padding = new Thickness(pad, pad * 0.72, pad, pad * 0.72);
            _bubbleBorder.MaxWidth = Math.Max(190, 240 * bs);

            _bubbleTitle.FontSize = Math.Max(11, 13 * bs);
            _bubbleTitle.Foreground = new SolidColorBrush(isDark ? Color.FromRgb(248, 249, 252) : Color.FromRgb(22, 24, 30));
            _bubbleDetail.FontSize = Math.Max(9.5, 10.5 * bs);
            _bubbleDetail.Foreground = new SolidColorBrush(isDark ? Color.FromRgb(184, 190, 204) : Color.FromRgb(94, 100, 112));

            var scaling = _manifest.RenderMode == "pixel" ? BitmapScalingMode.NearestNeighbor : BitmapScalingMode.HighQuality;
            RenderOptions.SetBitmapScalingMode(_petImage, scaling);
        }

        private void RefreshAllViews(bool force)
        {
            var clip = _animation.CurrentClip;
            var rel = _animation.CurrentFrameRelPath;
            var frameKey = (clip != null ? clip.RootDir : "") + "|" + (rel ?? "") + "|" + _scale.ToString("0.00", CultureInfo.InvariantCulture);
            if (force || frameKey != _lastFrameKey)
            {
                _lastFrameKey = frameKey;
                if (clip != null && !string.IsNullOrEmpty(rel))
                {
                    var bmp = _frames.Get(clip.RootDir, rel);
                    if (bmp != null)
                    {
                        _petImage.Source = bmp;
                        _petImage.Width = Math.Max(28, clip.EffectiveWidth * _scale);
                        _petImage.Height = Math.Max(28, clip.EffectiveHeight * _scale);
                    }
                    // Prefetch next frame
                    var nextRel = _animation.NextFrameRelPath;
                    if (!string.IsNullOrEmpty(nextRel)) _frames.Get(clip.RootDir, nextRel);
                }
            }

            var bMsg = _bubbleEnabled ? (_animation.BubbleMessage ?? "") : "";
            var bDet = _bubbleEnabled ? (_animation.BubbleDetail ?? "") : "";
            var bSig = bMsg + "\u0001" + bDet + "\u0001" + _bubbleTheme + "\u0001" + _scale.ToString("0.00", CultureInfo.InvariantCulture);
            if (force || bSig != _lastBubbleSig)
            {
                _lastBubbleSig = bSig;
                AnchorBottomDuring(delegate()
                {
                    if (string.IsNullOrEmpty(bMsg))
                    {
                        _bubbleBorder.Visibility = Visibility.Collapsed;
                    }
                    else
                    {
                        _bubbleTitle.Text = bMsg;
                        if (string.IsNullOrEmpty(bDet))
                        {
                            _bubbleDetail.Visibility = Visibility.Collapsed;
                        }
                        else
                        {
                            _bubbleDetail.Text = bDet;
                            _bubbleDetail.Visibility = Visibility.Visible;
                        }
                        _bubbleBorder.Visibility = Visibility.Visible;
                    }
                });
            }

            var nSig = string.Join("|", _animation.Notices.Select(n => n.Id + ":" + n.Title + ":" + n.Detail + ":" + n.State))
                + "|" + _bubbleTheme + "|" + _scale.ToString("0.00", CultureInfo.InvariantCulture);
            if (force || nSig != _lastNoticeSig)
            {
                _lastNoticeSig = nSig;
                AnchorBottomDuring(RebuildNoticeCards);
            }
        }

        private void RebuildNoticeCards()
        {
            _noticeStack.Children.Clear();
            if (_animation.Notices.Count == 0) return;

            var bs = BubbleScale;
            var isDark = _bubbleTheme == "dark";
            var bg = new SolidColorBrush(isDark ? Color.FromArgb(242, 28, 32, 42) : Color.FromArgb(246, 255, 255, 255));
            var borderBrush = new SolidColorBrush(isDark ? Color.FromArgb(60, 255, 255, 255) : Color.FromArgb(35, 0, 0, 0));
            var titleFg = new SolidColorBrush(isDark ? Color.FromRgb(248, 250, 255) : Color.FromRgb(20, 24, 34));
            var detailFg = new SolidColorBrush(isDark ? Color.FromRgb(180, 188, 204) : Color.FromRgb(92, 98, 112));

            foreach (var notice in _animation.Notices)
            {
                var captured = notice;
                Color accentColor;
                if (notice.State == "ERROR") accentColor = Color.FromRgb(230, 72, 66);
                else if (notice.State == "WAITING") accentColor = Color.FromRgb(240, 165, 36);
                else accentColor = Color.FromRgb(42, 168, 102);

                var dot = new Border
                {
                    Width = 8,
                    Height = 8,
                    CornerRadius = new CornerRadius(4),
                    Background = new SolidColorBrush(accentColor),
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, 0, 7, 0)
                };
                var textStack = new StackPanel { Orientation = Orientation.Vertical };
                textStack.Children.Add(new TextBlock
                {
                    Text = notice.Title,
                    FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI, sans-serif"),
                    FontSize = Math.Max(10.5, 12.2 * bs),
                    FontWeight = FontWeights.SemiBold,
                    Foreground = titleFg,
                    TextTrimming = TextTrimming.CharacterEllipsis
                });
                if (!string.IsNullOrEmpty(notice.Detail))
                {
                    textStack.Children.Add(new TextBlock
                    {
                        Text = notice.Detail,
                        FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI, sans-serif"),
                        FontSize = Math.Max(9.5, 10.2 * bs),
                        Foreground = detailFg,
                        TextTrimming = TextTrimming.CharacterEllipsis,
                        Margin = new Thickness(0, 1, 0, 0)
                    });
                }

                var row = new DockPanel { Background = Brushes.Transparent };
                DockPanel.SetDock(dot, Dock.Left);
                row.Children.Add(dot);
                row.Children.Add(textStack);

                var card = new Border
                {
                    Child = row,
                    Background = bg,
                    BorderBrush = borderBrush,
                    BorderThickness = new Thickness(1),
                    CornerRadius = new CornerRadius(Math.Max(7, 10 * bs)),
                    Padding = new Thickness(Math.Max(8, 10 * bs), Math.Max(5, 6 * bs), Math.Max(8, 10 * bs), Math.Max(5, 6 * bs)),
                    Margin = new Thickness(0, 0, 0, 5),
                    MinWidth = Math.Max(170, 210 * bs),
                    MaxWidth = Math.Max(220, 270 * bs),
                    Cursor = Cursors.Hand,
                    Effect = new DropShadowEffect { Color = Colors.Black, BlurRadius = 10, ShadowDepth = 2, Opacity = 0.2 }
                };
                card.MouseLeftButtonDown += delegate(object s, MouseButtonEventArgs ev)
                {
                    ev.Handled = true;
                    OnNoticeClicked(captured);
                };
                _noticeStack.Children.Add(card);
            }
        }

        private void OnBubbleMouseDown(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            CancelPendingSingleClick();
            if (_animation.Notices.Count > 0)
            {
                OnNoticeClicked(_animation.Notices[0]);
                return;
            }
            WinHostActivator.ActivateParentHost();
            PetProtocol.Write(new Dictionary<string, object>
            {
                { "kind", "interaction" },
                { "source", "click" },
                { "action", "poke" },
                { "zone", "head" },
                { "clickCount", 1 }
            });
        }

        private void OnNoticeClicked(PetNotice notice)
        {
            CancelPendingSingleClick();
            _animation.ClearNotices(notice.Id, null);
            RefreshAllViews(false);
            if (!string.IsNullOrEmpty(notice.SessionId))
            {
                WinHostActivator.ActivateParentHost();
                PetProtocol.Write(new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "click" },
                    { "action", "notice-open-session" },
                    { "noticeId", notice.Id },
                    { "sessionId", notice.SessionId }
                });
            }
            else
            {
                PetProtocol.Write(new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "click" },
                    { "action", "notice-dismiss" },
                    { "noticeId", notice.Id }
                });
            }
        }

        private void CancelPendingSingleClick()
        {
            if (_singleClickTimer != null)
            {
                _singleClickTimer.Stop();
                _singleClickTimer = null;
            }
        }

        private string ComputeZone(Point p)
        {
            var w = Math.Max(1.0, _petImage.ActualWidth);
            var h = Math.Max(1.0, _petImage.ActualHeight);
            if (p.Y < h * _manifest.HeadRatio) return "head";
            if (p.X > w * _manifest.TailRatio) return "tail";
            return "body";
        }

        private void OnPetMouseDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ClickCount >= 2)
            {
                CancelPendingSingleClick();
                _isPointerDown = false;
                _isDragging = false;
                if (e.ClickCount == 2)
                {
                    var zone = ComputeZone(e.GetPosition(_petImage));
                    WinHostActivator.ActivateParentHost();
                    PetProtocol.Write(new Dictionary<string, object>
                    {
                        { "kind", "interaction" },
                        { "source", "click" },
                        { "action", "quick-reply-recent" },
                        { "zone", zone },
                        { "clickCount", 2 }
                    });
                }
                e.Handled = true;
                return;
            }

            _isPointerDown = true;
            _isDragging = false;
            _lastClickLocal = e.GetPosition(_petImage);
            _lastClickZone = ComputeZone(_lastClickLocal);
            _dragStartScreen = PointToScreen(e.GetPosition(this));
            _dragStartLeft = Left;
            _dragStartTop = Top;
            _petHost.CaptureMouse();
            e.Handled = true;
        }

        private void OnPetMouseMove(object sender, MouseEventArgs e)
        {
            if (!_isPointerDown) return;
            var nowScreen = PointToScreen(e.GetPosition(this));
            var dx = nowScreen.X - _dragStartScreen.X;
            var dy = nowScreen.Y - _dragStartScreen.Y;
            if (!_isDragging && (Math.Abs(dx) > 4 || Math.Abs(dy) > 4))
            {
                _isDragging = true;
                CancelPendingSingleClick();
            }
            if (_isDragging)
            {
                // Convert physical pixels to DIPs
                var source = PresentationSource.FromVisual(this);
                double scaleX = source != null && source.CompositionTarget != null ? source.CompositionTarget.TransformFromDevice.M11 : 1.0;
                double scaleY = source != null && source.CompositionTarget != null ? source.CompositionTarget.TransformFromDevice.M22 : 1.0;
                Left = _dragStartLeft + dx * scaleX;
                Top = _dragStartTop + dy * scaleY;
            }
        }

        private void OnPetMouseUp(object sender, MouseButtonEventArgs e)
        {
            if (!_isPointerDown) return;
            _isPointerDown = false;
            if (_petHost.IsMouseCaptured) _petHost.ReleaseMouseCapture();

            if (_isDragging)
            {
                _isDragging = false;
                PersistLayout();
                e.Handled = true;
                return;
            }

            var zone = _lastClickZone;
            CancelPendingSingleClick();
            _singleClickTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(220) };
            _singleClickTimer.Tick += delegate
            {
                CancelPendingSingleClick();
                WinHostActivator.ActivateParentHost();
                PetProtocol.Write(new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "click" },
                    { "action", "poke" },
                    { "zone", zone },
                    { "clickCount", 1 }
                });
            };
            _singleClickTimer.Start();
            e.Handled = true;
        }

        private void OnPetRightClick(object sender, MouseButtonEventArgs e)
        {
            CancelPendingSingleClick();
            var menu = BuildContextMenu();
            menu.PlacementTarget = _petHost;
            menu.IsOpen = true;
            e.Handled = true;
        }

        private ContextMenu BuildContextMenu()
        {
            var menu = new ContextMenu();

            var newSessionItem = new MenuItem { Header = "新建会话" };
            newSessionItem.Click += delegate
            {
                WinHostActivator.ActivateParentHost();
                PetProtocol.Write(new Dictionary<string, object>
                {
                    { "kind", "interaction" },
                    { "source", "menu" },
                    { "action", "new-assistant-session" }
                });
            };
            menu.Items.Add(newSessionItem);

            if (_sessions.Count > 0)
            {
                var sessMenu = new MenuItem { Header = "小助理对话" };
                foreach (var s in _sessions.Take(8))
                {
                    var captured = s;
                    var item = new MenuItem
                    {
                        Header = captured.Title,
                        IsChecked = captured.Active
                    };
                    item.Click += delegate
                    {
                        WinHostActivator.ActivateParentHost();
                        PetProtocol.Write(new Dictionary<string, object>
                        {
                            { "kind", "interaction" },
                            { "source", "menu" },
                            { "action", "open-assistant-session" },
                            { "sessionId", captured.SessionId }
                        });
                    };
                    sessMenu.Items.Add(item);
                }
                menu.Items.Add(sessMenu);
            }

            menu.Items.Add(new Separator());

            var sizeMenu = new MenuItem { Header = "宠物尺寸" };
            var presets = new[]
            {
                new KeyValuePair<string, double>("迷你 (40%)", 0.40),
                new KeyValuePair<string, double>("小 (55%)", 0.55),
                new KeyValuePair<string, double>("中 (70%)", 0.70),
                new KeyValuePair<string, double>("大 (100%)", 1.00)
            };
            foreach (var preset in presets)
            {
                var val = preset.Value;
                var item = new MenuItem
                {
                    Header = preset.Key,
                    IsChecked = Math.Abs(_scale - val) < 0.03
                };
                item.Click += delegate
                {
                    _scale = PetConfigRules.ClampScale(val);
                    _scaleCustomizedByUser = true;
                    AnchorBottomDuring(delegate() { ApplyVisualMetrics(); RefreshAllViews(true); });
                    PersistLayout();
                    EmitSettings("scale", _scale);
                };
                sizeMenu.Items.Add(item);
            }
            menu.Items.Add(sizeMenu);

            if (_availableSkins.Count > 0)
            {
                var skinMenu = new MenuItem { Header = "切换形象" };
                foreach (var sk in _availableSkins)
                {
                    var captured = sk;
                    var item = new MenuItem
                    {
                        Header = captured.Name,
                        IsChecked = captured.Id == _currentSkinId
                    };
                    item.Click += delegate { EmitSettings("skin", captured.Id); };
                    skinMenu.Items.Add(item);
                }
                menu.Items.Add(skinMenu);
            }

            var bubbleItem = new MenuItem { Header = "显示气泡", IsChecked = _bubbleEnabled };
            bubbleItem.Click += delegate
            {
                _bubbleEnabled = !_bubbleEnabled;
                RefreshAllViews(true);
                PersistLayout();
                EmitSettings("bubbleEnabled", _bubbleEnabled);
            };
            menu.Items.Add(bubbleItem);

            var themeMenu = new MenuItem { Header = "气泡配色" };
            var lightItem = new MenuItem { Header = "浅色（黑字）", IsChecked = _bubbleTheme == "light" };
            lightItem.Click += delegate
            {
                _bubbleTheme = "light";
                ApplyVisualMetrics();
                RefreshAllViews(true);
                PersistLayout();
                EmitSettings("bubbleTheme", "light");
            };
            var darkItem = new MenuItem { Header = "深色（白字）", IsChecked = _bubbleTheme == "dark" };
            darkItem.Click += delegate
            {
                _bubbleTheme = "dark";
                ApplyVisualMetrics();
                RefreshAllViews(true);
                PersistLayout();
                EmitSettings("bubbleTheme", "dark");
            };
            themeMenu.Items.Add(lightItem);
            themeMenu.Items.Add(darkItem);
            menu.Items.Add(themeMenu);

            var reducedItem = new MenuItem { Header = "减少动效", IsChecked = _reducedMotion };
            reducedItem.Click += delegate
            {
                _reducedMotion = !_reducedMotion;
                if (_reducedMotion) _frames.Purge();
                PersistLayout();
                EmitSettings("reducedMotion", _reducedMotion);
            };
            menu.Items.Add(reducedItem);

            var soundItem = new MenuItem { Header = "提示音", IsChecked = _soundEnabled };
            soundItem.Click += delegate
            {
                _soundEnabled = !_soundEnabled;
                PersistLayout();
                EmitSettings("soundEnabled", _soundEnabled);
            };
            menu.Items.Add(soundItem);

            menu.Items.Add(new Separator());

            var actions = new[]
            {
                new KeyValuePair<string, string>("投喂点心", "feed"),
                new KeyValuePair<string, string>("戳一下", "poke"),
                new KeyValuePair<string, string>("夸夸它", "praise"),
                new KeyValuePair<string, string>("摸摸头", "pat")
            };
            foreach (var act in actions)
            {
                var actionName = act.Value;
                var item = new MenuItem { Header = act.Key };
                item.Click += delegate
                {
                    PetProtocol.Write(new Dictionary<string, object>
                    {
                        { "kind", "interaction" },
                        { "source", "menu" },
                        { "action", actionName }
                    });
                };
                menu.Items.Add(item);
            }

            var homeItem = new MenuItem { Header = "回到原位" };
            homeItem.Click += delegate { ResetToHomePosition(); };
            menu.Items.Add(homeItem);

            menu.Items.Add(new Separator());

            var hideItem = new MenuItem { Header = "本次隐藏" };
            hideItem.Click += delegate
            {
                _hiddenByRequest = true;
                Hide();
            };
            menu.Items.Add(hideItem);

            return menu;
        }

        private void EmitSettings(string key, object value)
        {
            PetProtocol.Write(new Dictionary<string, object>
            {
                { "kind", "settings" },
                { key, value }
            });
        }

        private void PersistLayout()
        {
            _layout.Save(new PetLayoutSnapshot
            {
                X = Left,
                Y = Top,
                Scale = _scale,
                BubbleEnabled = _bubbleEnabled,
                BubbleTheme = _bubbleTheme,
                ReducedMotion = _reducedMotion,
                SoundEnabled = _soundEnabled
            });
        }
    }

    internal static class Program
    {
        private static string LocateBuiltinManifest()
        {
            try
            {
                var dir = AppDomain.CurrentDomain.BaseDirectory;
                for (int i = 0; i < 8 && !string.IsNullOrEmpty(dir); i++)
                {
                    var candidate = Path.Combine(dir, "assets", "pack", "pet-manifest.json");
                    if (File.Exists(candidate)) return Path.GetFullPath(candidate);
                    var parent = Directory.GetParent(dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                    dir = parent != null ? parent.FullName : null;
                }
            }
            catch { }
            return null;
        }

        [STAThread]
        public static int Main(string[] args)
        {
            PetProtocol.InitStdio();

            bool headless = false;
            string explicitManifest = null;
            string layoutPath = null;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--headless") headless = true;
                else if (args[i] == "--manifest" && i + 1 < args.Length) explicitManifest = args[++i];
                else if (args[i] == "--layout" && i + 1 < args.Length) layoutPath = args[++i];
            }

            var builtinManifest = LocateBuiltinManifest();
            var targetPath = PetManifest.ResolveTarget(explicitManifest);
            if (string.IsNullOrEmpty(targetPath))
            {
                var envRoot = Environment.GetEnvironmentVariable("DSH_ASSISTANT_ASSET_ROOT");
                targetPath = PetManifest.ResolveTarget(envRoot);
            }
            if (string.IsNullOrEmpty(targetPath)) targetPath = builtinManifest;

            if (string.IsNullOrEmpty(targetPath))
            {
                Console.Error.WriteLine("dsh-assistant: pet-manifest.json not found (pass --manifest or set DSH_ASSISTANT_ASSET_ROOT)");
                return 2;
            }

            PetManifest manifest;
            try
            {
                manifest = PetManifest.Load(targetPath, builtinManifest);
            }
            catch (Exception ex)
            {
                if (!string.IsNullOrEmpty(builtinManifest) && !string.Equals(builtinManifest, targetPath, StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        manifest = PetManifest.Load(builtinManifest, null);
                    }
                    catch
                    {
                        Console.Error.WriteLine("dsh-assistant: " + ex.Message);
                        return 2;
                    }
                }
                else
                {
                    Console.Error.WriteLine("dsh-assistant: " + ex.Message);
                    return 2;
                }
            }

            var layoutStore = new PetLayoutStore(layoutPath);
            if (headless)
            {
                var runner = new PetHeadlessRunner(manifest, layoutStore, builtinManifest);
                runner.Run();
                return 0;
            }

            var app = new Application();
            app.ShutdownMode = ShutdownMode.OnMainWindowClose;
            var win = new PetWindowApp(manifest, layoutStore, builtinManifest);
            app.Run(win);
            return 0;
        }
    }
}
