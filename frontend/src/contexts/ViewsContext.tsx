import { createContext, useContext, useEffect } from 'react';
import type { ReactNode } from 'react';

import {
  useViewsQuery,
  useCreateViewMutation,
  useUpdateViewMutation,
  useDeleteViewMutation,
  useRemoveViewSourcesMutation,
  useCreateViewSnapshotMutation,
  useRenameViewSnapshotMutation,
  useDeleteViewSnapshotMutation,
  useRestoreViewSnapshotMutation
} from '@/queries/viewQueries';

type ViewsContextType = {
  allViewsQuery: ReturnType<typeof useViewsQuery>;
  createViewMutation: ReturnType<typeof useCreateViewMutation>;
  updateViewMutation: ReturnType<typeof useUpdateViewMutation>;
  deleteViewMutation: ReturnType<typeof useDeleteViewMutation>;
  removeViewSourcesMutation: ReturnType<typeof useRemoveViewSourcesMutation>;
  createViewSnapshotMutation: ReturnType<typeof useCreateViewSnapshotMutation>;
  renameViewSnapshotMutation: ReturnType<typeof useRenameViewSnapshotMutation>;
  deleteViewSnapshotMutation: ReturnType<typeof useDeleteViewSnapshotMutation>;
  restoreViewSnapshotMutation: ReturnType<
    typeof useRestoreViewSnapshotMutation
  >;
};

const ViewsContext = createContext<ViewsContextType | null>(null);

export const useViewsContext = () => {
  const context = useContext(ViewsContext);
  if (!context) {
    throw new Error('useViewsContext must be used within a ViewsProvider');
  }
  return context;
};

export const ViewsProvider = ({
  children
}: {
  readonly children: ReactNode;
}) => {
  // Drafts left in the browser by 4.3 and earlier; nothing reads them now.
  useEffect(() => {
    Object.keys(localStorage)
      .filter(key => key.startsWith('fg-view-draft:'))
      .forEach(key => localStorage.removeItem(key));
  }, []);
  const allViewsQuery = useViewsQuery();
  const createViewMutation = useCreateViewMutation();
  const updateViewMutation = useUpdateViewMutation();
  const deleteViewMutation = useDeleteViewMutation();
  const removeViewSourcesMutation = useRemoveViewSourcesMutation();
  const createViewSnapshotMutation = useCreateViewSnapshotMutation();
  const renameViewSnapshotMutation = useRenameViewSnapshotMutation();
  const deleteViewSnapshotMutation = useDeleteViewSnapshotMutation();
  const restoreViewSnapshotMutation = useRestoreViewSnapshotMutation();

  const value: ViewsContextType = {
    allViewsQuery,
    createViewMutation,
    updateViewMutation,
    deleteViewMutation,
    removeViewSourcesMutation,
    createViewSnapshotMutation,
    renameViewSnapshotMutation,
    deleteViewSnapshotMutation,
    restoreViewSnapshotMutation
  };

  return (
    <ViewsContext.Provider value={value}>{children}</ViewsContext.Provider>
  );
};

export default ViewsContext;
