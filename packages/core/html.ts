import type { DefaultTreeAdapterTypes as Dom } from "parse5";

export function walk(root: Dom.Node) {
  const nodes = [root],
    out: Dom.Element[] = [];
  while (nodes.length) {
    const node = nodes.pop() as Dom.Node;
    if ("tagName" in node) {
      if (["style", "script", "noscript", "template", "iframe"].includes(node.tagName)) continue;
      out.push(node);
    }
    if ("childNodes" in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]);
    if (nodes.length + out.length > 60000) throw Error("SIZE_LIMIT");
  }
  return out;
}

export const attr = (n: Dom.Element, key: string) => n.attrs.find((a) => a.name === key)?.value ?? "";

export function text(root: Dom.Node, depth = 0): string {
  if (depth > 60) return "";
  if ("value" in root) return root.value;
  if ("childNodes" in root) return root.childNodes.map((n) => text(n, depth + 1)).join("");
  return "";
}
