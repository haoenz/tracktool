// Server manifests use version-specific IDs. Client snapshots use ordinals so
// the same observations can be reused after a metadata-only edit.
export function displayPlan<T extends string | number>(
  order: T[],
  ignored: T[],
  tunnels: { from: T; to: T }[],
) {
  const hidden = new Set(ignored);
  return {
    visible: order.filter((id) => !hidden.has(id)),
    edges: tunnels.filter((e) => !hidden.has(e.from) && !hidden.has(e.to)),
  };
}
