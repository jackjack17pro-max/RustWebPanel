using System.Collections.Generic;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("AutoBoatEngine", "Jack Nova", "3.4.0")]
    [Description("Automatically starts a motorboat/RHIB engine with a startup delay and stops it when the driver leaves.")]
    public class AutoBoatEngine : RustPlugin
    {
        private const float StartupDelay = 1f;

        private readonly Dictionary<MotorRowboat, float> startupBoats =
            new Dictionary<MotorRowboat, float>();

        private void Init()
        {
            Puts("AutoBoatEngine loaded.");
        }

        private static bool IsDriverSeat(BaseMountable mountable)
        {
            string name = mountable.ShortPrefabName;
            return name == "smallboatdriver" || name == "rhibdriver";
        }

        private object OnPlayerInput(BasePlayer player, InputState input)
        {
            if (player == null || input == null)
                return null;

            BaseMountable mounted = player.GetMounted();

            if (mounted == null)
                return null;

            if (!IsDriverSeat(mounted))
                return null;

            // MotorRowboat covers both the regular motorboat and the RHIB
            MotorRowboat boat = mounted.GetComponentInParent<MotorRowboat>();

            if (boat == null)
                return null;

            if (boat.GetDriver() != player)
                return null;

            if (startupBoats.TryGetValue(boat, out float unlockTime))
            {
                if (Time.realtimeSinceStartup < unlockTime)
                    return true;

                startupBoats.Remove(boat);
            }

            if (!input.IsDown(BUTTON.FORWARD) &&
                !input.IsDown(BUTTON.BACKWARD))
                return null;

            if (boat.HasFlag(BaseEntity.Flags.On))
                return null;

            boat.EngineToggle(true);
            startupBoats[boat] = Time.realtimeSinceStartup + StartupDelay;

            return true;
        }

        private void OnEntityDismounted(BaseMountable mountable, BasePlayer player)
        {
            if (mountable == null || player == null)
                return;

            if (!IsDriverSeat(mountable))
                return;

            MotorRowboat boat = mountable.GetComponentInParent<MotorRowboat>();

            if (boat == null)
                return;

            startupBoats.Remove(boat);

            if (boat.HasFlag(BaseEntity.Flags.On))
                boat.EngineToggle(false);
        }

        private void Unload()
        {
            startupBoats.Clear();
        }
    }
}