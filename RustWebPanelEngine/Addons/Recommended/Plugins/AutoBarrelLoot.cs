using System.Collections.Generic;
using UnityEngine;

namespace Oxide.Plugins
{
    [Info("AutoBarrelLoot", "Jack Nova", "1.2.1")]
    [Description("Automatically collects loot dropped from nearby barrels.")]
    public class AutoBarrelLoot : RustPlugin
    {
        private const float CollectionDelay = 0.5f;
        private const float MatchRadius = 8f;
        private const float PendingLifetime = 3f;
        private const float MaxCollectionDistance = 2f;

        private readonly List<PendingBarrel> pendingBarrels = new List<PendingBarrel>();
        private readonly HashSet<DroppedItem> scheduledItems = new HashSet<DroppedItem>();

        private class PendingBarrel
        {
            public BasePlayer Player;
            public Vector3 Position;
            public float CreatedAt;
        }

        private void OnEntityDeath(BaseCombatEntity entity, HitInfo info)
        {
            if (entity == null || info == null)
                return;

            if (!IsBarrel(entity))
                return;

            BasePlayer player = info.InitiatorPlayer;

            if (player == null || !player.IsConnected)
                return;

            Vector3 barrelPosition = entity.transform.position;
            Vector3 playerPosition = player.transform.position;
            Vector3 nearestBarrelPoint = entity.ClosestPoint(playerPosition);

            if (Vector3.Distance(playerPosition, nearestBarrelPoint) > MaxCollectionDistance)
                return;

            PendingBarrel pending = new PendingBarrel
            {
                Player = player,
                Position = barrelPosition,
                CreatedAt = Time.realtimeSinceStartup
            };

            pendingBarrels.Add(pending);

            timer.Once(PendingLifetime, () =>
            {
                pendingBarrels.Remove(pending);
            });
        }

        private bool IsBarrel(BaseCombatEntity entity)
        {
            string prefab = entity.ShortPrefabName;

            if (string.IsNullOrEmpty(prefab))
                return false;

            prefab = prefab.ToLowerInvariant();

            return prefab.Contains("barrel") || prefab.Contains("diesel");
        }

        private void OnEntitySpawned(BaseNetworkable networkable)
        {
            DroppedItem droppedItem = networkable as DroppedItem;

            if (droppedItem == null || droppedItem.item == null)
                return;

            if (scheduledItems.Contains(droppedItem))
                return;

            PendingBarrel nearest = null;
            float nearestDistance = MatchRadius;

            float currentTime = Time.realtimeSinceStartup;

            foreach (PendingBarrel pending in pendingBarrels)
            {
                if (pending.Player == null || !pending.Player.IsConnected)
                    continue;

                if (currentTime - pending.CreatedAt > PendingLifetime)
                    continue;

                float distance = Vector3.Distance(
                    pending.Position,
                    droppedItem.transform.position
                );

                if (distance < nearestDistance)
                {
                    nearestDistance = distance;
                    nearest = pending;
                }
            }

            if (nearest == null)
                return;

            BasePlayer player = nearest.Player;
            Item item = droppedItem.item;

            scheduledItems.Add(droppedItem);

            timer.Once(CollectionDelay, () =>
            {
                scheduledItems.Remove(droppedItem);
                CollectItem(droppedItem, item, player);
            });
        }

        private void CollectItem(DroppedItem droppedItem, Item item, BasePlayer player)
        {
            if (droppedItem == null || droppedItem.IsDestroyed)
                return;

            if (item == null || player == null || !player.IsConnected)
                return;

            if (droppedItem.item != item)
                return;

            if (item.amount <= 0 || item.parent != null)
                return;

            ItemContainer main = player.inventory.containerMain;
            ItemContainer belt = player.inventory.containerBelt;

            if (main != null)
                item.MoveToContainer(main, -1, true);

            if (item == null || item.amount <= 0 || item.parent != null)
            {
                if (!droppedItem.IsDestroyed)
                    droppedItem.Kill();

                return;
            }

            if (belt != null)
                item.MoveToContainer(belt, -1, true);

            if (item == null || item.amount <= 0 || item.parent != null)
            {
                if (!droppedItem.IsDestroyed)
                    droppedItem.Kill();
            }
        }

        private void Unload()
        {
            pendingBarrels.Clear();
            scheduledItems.Clear();
        }
    }
}
