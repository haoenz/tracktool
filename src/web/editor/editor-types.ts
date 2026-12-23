export type EditorProps = {
  initialEntry: string;
  view?: "edit" | "display" | "history";
  active?: boolean;
  onEntryChange?: (id: string) => void;
  onHeaderChange?: (
    header:
      { title: string; backLabel: string; onBack: () => void } | undefined,
  ) => void;
};
export type EditorView = NonNullable<EditorProps["view"]>;
