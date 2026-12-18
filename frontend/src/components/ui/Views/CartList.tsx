import { useMemo } from 'react';
import { Typography } from '@material-tailwind/react';
import toast from 'react-hot-toast';

import CartDatasetRow from '@/components/ui/Views/CartDatasetRow';
import CreateViewButton from '@/components/ui/Views/CreateViewButton';
import FgButton from '@/components/designSystem/atoms/FgButton';
import { useCartContext } from '@/contexts/CartContext';
import { useCartDimensionCheck } from '@/hooks/useCartDimensionCheck';
import { useExpandAll } from '@/hooks/useExpandAll';
import type { DatasetRef } from '@/hooks/useCartDimensionCheck';
import { datasetKey } from '@/utils/pathHandling';
import type { CartItem } from '@/contexts/CartContext';
import type { ReactNode } from 'react';

type CartGroup = {
  fsp_name: string;
  path: string;
  label: string;
  items: CartItem[];
};

function groupCartByDataset(cart: CartItem[]): CartGroup[] {
  const groups = new Map<string, CartGroup>();
  for (const item of cart) {
    const key = datasetKey(item.fsp_name, item.path);
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
      // Prefer the base (no-channel) entry's label for the dataset row.
      if (!item.channel) {
        existing.label = item.label;
      }
    } else {
      // A channel-only entry's label is the channel name (e.g. "DAPI"), not
      // the dataset name - fall back to the path until/unless a base entry
      // shows up, rather than letting a channel string become the header.
      groups.set(key, {
        fsp_name: item.fsp_name,
        path: item.path,
        label: item.channel ? item.path : item.label,
        items: [item]
      });
    }
  }
  return Array.from(groups.values());
}

type CartListProps = {
  /** The open View's datasets, in layer order: the dimension reference. */
  readonly viewSources?: DatasetRef[];
  /** The cart's primary action beside "Clear cart". Default: Create View. */
  readonly action?: (ctx: {
    cart: CartItem[];
    hasMismatch: boolean;
    /** Some dataset is still being probed, so hasMismatch isn't final. */
    checking: boolean;
  }) => ReactNode;
};

export default function CartList({ action, viewSources }: CartListProps) {
  const { cart, clearCart } = useCartContext();

  const cartGroups = useMemo(() => groupCartByDataset(cart), [cart]);
  const { rowProps, toggle } = useExpandAll(
    cartGroups.map(g => datasetKey(g.fsp_name, g.path))
  );
  const { mismatchedKeys, hasMismatch, kindByKey } = useCartDimensionCheck(
    cart,
    viewSources
  );
  const checking = cartGroups.some(
    g =>
      (kindByKey.get(datasetKey(g.fsp_name, g.path)) ?? 'loading') === 'loading'
  );

  const handleClearCart = async () => {
    try {
      await clearCart();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Clear failed');
    }
  };

  if (cart.length === 0) {
    return (
      <Typography className="text-foreground/70">
        Your Layer Cart is empty. Add datasets from the file browser.
      </Typography>
    );
  }

  // Named for its datasets, like a View opened from the file browser.
  const first = cartGroups[0];
  const viewName =
    (first.path.split('/').filter(Boolean).pop() || first.label) +
    (cartGroups.length > 1 ? ` + ${cartGroups.length - 1} more` : '');

  return (
    <div className="flex flex-col gap-3">
      {toggle}
      {cartGroups.map(group => (
        <CartDatasetRow
          fsp_name={group.fsp_name}
          items={group.items}
          key={datasetKey(group.fsp_name, group.path)}
          {...rowProps(datasetKey(group.fsp_name, group.path))}
          kind={
            kindByKey.get(datasetKey(group.fsp_name, group.path)) ?? 'loading'
          }
          label={group.label}
          mismatch={mismatchedKeys.has(datasetKey(group.fsp_name, group.path))}
          path={group.path}
        />
      ))}
      <div className="flex gap-3">
        {action ? (
          action({ cart, hasMismatch, checking })
        ) : (
          <CreateViewButton
            datasets={cart}
            hasMismatch={hasMismatch}
            label="Create View"
            name={viewName}
            onCreated={() => {
              // Fire-and-forget: the View already exists and is open. Worst
              // case is a stale cart item, which is low-stakes and
              // independently retryable via "Clear cart".
              clearCart().catch(() => {
                toast.error('View created, but the cart could not be cleared');
              });
            }}
          />
        )}
        <FgButton
          color="error"
          onClick={() => void handleClearCart()}
          variant="ghost"
        >
          Clear cart
        </FgButton>
      </div>
    </div>
  );
}
