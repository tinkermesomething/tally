/** The category tree as one pick list: parents, then "Parent — child". */
export function flattenCategories(tree: { id: number; name: string; children: { id: number; name: string }[] }[]): { id: number; name: string }[] {
  return tree.flatMap((c) => [{ id: c.id, name: c.name }, ...c.children.map((child) => ({ id: child.id, name: `${c.name} — ${child.name}` }))]);
}
