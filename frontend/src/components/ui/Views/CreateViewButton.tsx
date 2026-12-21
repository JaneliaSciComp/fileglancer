import { useCreateViewFlow } from '@/hooks/useCreateViewFlow';
import FgButton from '@/components/designSystem/atoms/FgButton';
import type { CartItem } from '@/queries/preferencesQueries';
import type { View } from '@/queries/viewQueries';

interface CreateViewButtonProps {
  readonly datasets: CartItem[];
  readonly name: string;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly hasMismatch?: boolean;
  readonly onCreated?: (view: View) => void;
}

/** Creates a scratch View of `datasets` and opens it, without asking a name. */
export default function CreateViewButton({
  datasets,
  name,
  label = 'Create View',
  disabled = false,
  hasMismatch = false,
  onCreated
}: CreateViewButtonProps) {
  const { startScratchView, dialog, pending } = useCreateViewFlow();

  return (
    <>
      <FgButton
        disabled={disabled || pending}
        onClick={() =>
          startScratchView(datasets, name, { hasMismatch, onCreated })
        }
      >
        {label}
      </FgButton>
      {dialog}
    </>
  );
}
