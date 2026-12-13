/**
 * 模型可见的作画指南。
 *
 * 工具描述塞不下完整规则，但模型又必须具备「坐标、样式、间距、自查」这套
 * 常识才能一次画对；所以拆成两份文本：`SHORT` 进工具描述（每次请求都在
 * 上下文里，必须短），`FULL` 只在显式调用 `guide` 动作时返回。
 *
 * 两份都是给模型读的 Markdown，因此内容必须可执行：给出具体数值、可直接
 * 粘贴的 style 片段、以及「哪里错了 → 怎么改」的对应关系，绝不写「注意美观」
 * 这类无法落地的建议。
 */

/**
 * 精简版：随工具描述一起发送。控制在约 1500 字符内——它是每次请求都要付的
 * 固定成本，比完整版重要得多。
 */
export const DRAWIO_TOOL_GUIDE_SHORT = `## draw.io cheat sheet

Document: \`<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>…\`. Layer \`1\` is the default parent; ids must be unique.

Coordinates: origin is top-left, **y grows downward**, grid 10px — snap x/y/width/height to multiples of 10.

Vertex: \`<mxCell id="n1" value="Title" style="…" vertex="1" parent="1"><mxGeometry x="40" y="40" width="160" height="60" as="geometry"/></mxCell>\`
Edge: \`<mxCell id="e1" edge="1" parent="1" source="n1" target="n2" style="edgeStyle=orthogonalEdgeStyle;html=1;endArrow=block;"/>\`

Styles (append to the style string):
- box: \`rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;\`
- decision: \`rhombus;whiteSpace=wrap;html=1;fillColor=#fff2cc;strokeColor=#d6b656;\`
- circle: \`ellipse;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;\`
- database: \`shape=cylinder3;whiteSpace=wrap;html=1;size=15;\`
- group: \`container=1;collapsible=0;\` + children with \`parent=<group id>\`

Text: \`fontSize=14\` (\`16;fontStyle=1\` titles); ≤40 chars/line; wrap with \`<br>\` when \`html=1\`, plain \`\\n\` otherwise; \`whiteSpace=wrap\` gives ~10px padding.

Spacing: ≥**60px horizontally, 80px vertically**; align row tops; keep everything inside the page (850x1100).

Writing: \`get\` first for \`revision\`, then \`apply\` with \`base_revision\` + \`add\`/\`update\`/\`delete\`/\`connect\`. A stale revision means the user edited the canvas — re-read instead of forcing \`replace\`.

Self-check: \`screenshot\` after each batch of layout edits and whenever the user wants to see it — overlaps and edges crossing shapes are invisible in XML.`;

/**
 * 完整版：`guide` 动作返回。可以长一些（2–4 KB），因为模型是主动索取的。
 */
export const DRAWIO_TOOL_GUIDE_FULL = `${DRAWIO_TOOL_GUIDE_SHORT}

## Full workflow

1. \`create\` (optionally with \`xml\`) or \`import\` an existing file → you get \`session_id\` + \`revision\`.
2. \`get\` before every write to read the current \`revision\`. Writes require \`base_revision\` and fail with \`stale\` / \`user_edited\` if the user changed the canvas in the meantime — re-read and retry instead of forcing a \`replace\`.
3. \`apply\` for incremental edits (preferred), \`replace\` only for a full redesign.
4. \`screenshot\` to see what you drew; \`export\` when the user wants a file on disk.

## Compact cells (what \`get\` returns with view=compact)

\`\`\`
<cell id="n1" value="Load balancer" style="rounded=1;whiteSpace=wrap;html=1;" x="40" y="40" w="160" h="60"/>
<cell id="e1" edge="1" source="n1" target="n2" value="HTTPS" style="edgeStyle=orthogonalEdgeStyle;html=1;"/>
<cell id="e2" edge="1" source="n1" target="n2" points="200,120 200,240"/>
\`\`\`

Fields: \`id\` (stable, omit on add), \`value\` (label text, may contain \`<br>\` when \`html=1\`), \`style\`, \`x\` \`y\` \`w\` \`h\` (vertices only), \`edge=1\` plus \`source\`/\`target\` for edges, \`points\` for waypoints (absolute, \`"x,y x,y"\`), \`parent\` (defaults to layer \`1\`).

## The four operations (\`apply\`)

- \`{ "op": "add", "cell": { "id": "n3", "value": "Cache", "x": 40, "y": 200, "w": 160, "h": 60 } }\` — id is optional, the server assigns one; omit geometry for edges.
- \`{ "op": "update", "id": "n3", "patch": { "value": "Redis", "x": 60 } }\` — omitted fields keep their value, \`""\` clears explicitly. Use \`source: null\` / \`target: null\` to detach an edge.
- \`{ "op": "delete", "id": "n3" }\` — also removes edges attached to it.
- \`{ "op": "connect", "source": "n1", "target": "n2", "value": "reads", "style": "…" }\` — shorthand for adding an edge.

All operations in one \`apply\` succeed or fail together, so a batch that adds boxes and then connects them is safe.

## Layout rules that actually matter

- **Grid**: 10px. Snap every coordinate; off-grid values make orthogonal edges jog by a pixel.
- **Spacing**: 60px between columns, 80px between rows. Two boxes 10px apart read as one shape.
- **Alignment**: give every box in a row the same \`y\` and \`h\`, every box in a column the same \`x\` and \`w\`.
- **Sizing**: a 160x60 box holds roughly 2 lines of 20 characters at \`fontSize=14\`; go 200x80 before shrinking the font.
- **Page**: default page is 850x1100. A diagram wider than that still renders, but start at \`x=40,y=40\` and grow right/down so the export has no dead margin.
- **Diamonds** need more room than boxes: draw them 120x80 minimum, and let edges attach to the cell (not to a fixed point) so arrows hit the middle of the edge.
- **Containers**: a group is a vertex with \`container=1;collapsible=0;\`; children go in the same layer with \`parent\` = the group id and coordinates relative to the group's top-left.

## Symptoms → fixes

- **Boxes overlap** → you reused a coordinate. Recompute the row: \`y\` = previous row \`y + h + 80\`.
- **Label spills outside its box** → the text is longer than the box: widen the box, add \`<br>\`, or shorten the label. Do not lower \`fontSize\` below 12.
- **Edge crosses through a shape** → add a waypoint with \`points\` in the gap, or reorder the boxes so the connection is adjacent.
- **Edge attaches to the corner** → you set \`sourcePoint\`/\`targetPoint\` style entries; drop them and use \`source\`/\`target\` cell ids.
- **Diagram is cut off** → something has negative \`x\`/\`y\`; shift every cell by the same offset.
- **Nothing renders** → the XML is not valid mxfile; run \`get\` (view=xml) and check that every \`<mxCell>\` has an \`id\` and that vertices carry an \`<mxGeometry as="geometry"/>\`.

## screenshot vs export

- \`screenshot\` returns the PNG to you (and a preview link for the user). Use it to verify layout — it costs an image in the conversation, so take one after a batch of edits rather than after each cell.
- \`export\` writes a file: \`drawio\` (editable XML), \`png\` (raster, use \`max_width\`), \`svg\` (vector, best for documents and for re-scaling). Export only when the user asked for a file.

## Coordination

The canvas panel shows your edits live while it is open, and the user can edit the same session by hand. Their edits bump \`revision\`; a write with an older \`base_revision\` is rejected, which is the mechanism that stops you from overwriting their work. \`get\` tells you \`updated_by\` — when it is \`user\`, read the document again before your next write.`;

/** 完整作画指南；`guide` 动作与需要细节的场景都从这里取。 */
export function getDrawioGuide(): string {
	return DRAWIO_TOOL_GUIDE_FULL;
}
