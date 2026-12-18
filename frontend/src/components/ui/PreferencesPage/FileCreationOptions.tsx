import toast from 'react-hot-toast';

import FgSwitch from '@/components/designSystem/atoms/formElements/FgSwitch';
import FgFieldSet from '@/components/designSystem/molecules/FgFieldSet';
import { usePreferencesContext } from '@/contexts/PreferencesContext';

export default function FileCreationOptions() {
  const { createPolicy, updateCreatePolicy } = usePreferencesContext();

  return (
    <FgFieldSet
      helperText="Gives your group write access to files and folders you create in the Fileglancer web interface, in every file share including your home directory. The group is the parent folder's group if that folder is setgid, otherwise your primary group. Existing files and folders are not changed, and neither are files created by scripts, API tokens or apps."
      legend="Permissions for new files and folders"
    >
      <FgSwitch
        checked={createPolicy === 'group-writable'}
        id="group_writable"
        label="Make files and folders I create group-writable"
        onChange={async () => {
          const result = await updateCreatePolicy(
            createPolicy ? null : 'group-writable'
          );
          if (result.success) {
            toast.success(
              createPolicy
                ? 'New files and folders will use default permissions'
                : 'New files and folders will be group-writable'
            );
          } else {
            toast.error(result.error);
          }
        }}
        showState
      />
    </FgFieldSet>
  );
}
