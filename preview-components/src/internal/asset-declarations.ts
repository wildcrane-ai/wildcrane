import type { Collected } from './collect';
import { splitFileReference } from './file-references';
import { bodyComponentTags, previewComponents } from './references';

export type PreviewDeclaration = {
  name: string; attrs: Record<string, unknown>; file?: string; line: number; column?: number; at?: string;
  nodeOf: (src: string) => Collected | undefined;
};

export function* previewDeclarations(body: string, graph: Collected[]): Generator<PreviewDeclaration> {
  const nodes = new Map(graph.map(node => [node.key, node]));
  const roots = new Map(graph.flatMap(node => [...node.aliases].map(alias => [alias, node] as const)));
  const nodeOf = (src: string, parent?: Collected) => parent
    ? nodes.get(parent.dependencies.get(src) ?? '')
    : roots.get(src) ?? roots.get(splitFileReference(src)[0]);
  for (const { name, attrs, line } of bodyComponentTags(body)) {
    if (name === previewComponents.storyboard.name) {
      const parent = attrs.src ? nodeOf(attrs.src) : undefined;
      if (!parent?.file) continue;
      for (const item of parent.storyboard ?? []) {
        yield { name: previewComponents.asset.name, attrs: item.attrs, file: parent.file, ...item.location,
          nodeOf: (src: string) => nodeOf(src, parent) };
      }
    } else {
      yield { name, attrs: attrs as Record<string, unknown>, line, nodeOf: (src: string) => nodeOf(src) };
    }
  }
}
