import "@logseq/libs";
import type { BlockEntity, PageEntity } from "@logseq/libs/dist/LSPlugin";

function main() {
  // A cleared field gives "" and would bind "+1": fall back to the default.
  const modifier = (logseq.settings?.modifier as string)?.trim() || "alt";

  for (let level = 1; level <= 8; level++) {
    const label =
      level === 1
        ? "Level 1: collapse all blocks"
        : `Level ${level}: expand up to depth ${level - 1}`;

    logseq.App.registerCommandPalette(
      {
        key: `expand-to-level-${level}`,
        label,
        keybinding: {
          binding: [`${modifier}+${level}`, `${modifier}+num-${level}`],
          mode: "global",
        },
      },
      () => onShortcut(level),
    );
  }

  // A new page: stop working on the previous one.
  logseq.App.onRouteChanged(() => {
    latest++;
    mask(null);
  });

  logseq.onSettingsChanged(() => {
    logseq.UI.showMsg(
      "Please disable/re-enable the plugin for new keybindings to take effect.",
      "warning",
    );
  });

  logseq.useSettingsSchema([
    {
      key: "modifier",
      type: "string",
      default: "alt",
      title: "Modifier keys",
      description:
        'Prefix for all shortcuts. Recommended: "alt" (single-hand ergonomic). ' +
        'Alternatives: "ctrl", "ctrl+alt", "mod". ' +
        'Use "mod" for Cmd on macOS / Ctrl on Windows/Linux.',
    },
  ]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A block with children, as the outline stands now.
type Parent = {
  uuid: string;
  depth: number;
  parent?: Parent;
  collapsed: boolean;
};

// Children may come as ["uuid", id] references instead of blocks.
async function childrenOf(block?: BlockEntity | null): Promise<BlockEntity[]> {
  const children = await Promise.all(
    (block?.children ?? []).map((child) =>
      Array.isArray(child)
        ? logseq.Editor.getBlock(child[1], { includeChildren: true })
        : child,
    ),
  );
  return children.filter((b): b is BlockEntity => !!b?.uuid);
}

async function collectParents(
  blocks: BlockEntity[],
  depth = 0,
  parent?: Parent,
  out: Parent[] = [],
): Promise<Parent[]> {
  for (const block of blocks) {
    if (!block.children?.length) continue; // leaves cannot be collapsed
    const node: Parent = {
      uuid: block.uuid,
      depth,
      parent,
      collapsed: !!block["collapsed?"],
    };
    out.push(node);
    await collectParents(await childrenOf(block), depth + 1, node, out);
  }
  return out;
}

function isShown(node: Parent): boolean {
  for (let p = node.parent; p; p = p.parent) if (p.collapsed) return false;
  return true;
}

// Logseq shows a block collapsed or not from a per-view state when it has one,
// else from the block itself. Its API updates that state only for the view of the
// last edited block. A state another view keeps for a block of this run is stale,
// or turns stale once the run changes the block, and wins over it there (the
// journals home after editing a page). Drop them all then: every view shows the
// blocks as they are.
// The store cannot address one view (its keys are numbers), hence all of them:
// collapse states kept only by a view (linked references) reset too.
async function dropStaleViewStates(parents: Parent[]): Promise<void> {
  const repo = (await logseq.App.getCurrentGraph())?.url;
  if (!repo) return;
  const path = ["ui/collapsed-blocks", `@${repo}`];
  const [views, edited] = await Promise.all([
    logseq.App.getStateFromStore<Record<string, Record<string, boolean>>>(path),
    logseq.App.getStateFromStore<number>("editor/container-id"),
  ]);
  const stale = parents.some((n) =>
    Object.entries(views ?? {}).some(
      ([view, states]) =>
        n.uuid in states &&
        (view !== String(edited) || states[n.uuid] !== n.collapsed),
    ),
  );
  if (stale) await logseq.App.setStateFromStore(path, {});
}

// Logseq shows the zoomed block open whatever its saved state, unless the zoom view
// keeps its own state for it, as a click on its arrow sets. The API writes the state
// of the last edited view: make it the zoom view, as that click does. Not while
// editing: the editor relies on it.
async function editZoomView(uuid: string): Promise<void> {
  if (await logseq.Editor.checkEditing()) return;
  const views = await logseq.App.getStateFromStore<Record<string, number>>(
    "ui/cached-key->container-id",
  );
  const view = Object.entries(views ?? {}).find(([key]) =>
    key.includes(`"pageName" "${uuid}"`),
  )?.[1];
  if (view !== undefined) {
    await logseq.App.setStateFromStore("editor/container-id", view);
  }
}

// What the runs asked for each block. Logseq answers before it applies a change,
// and applies an expand only once it has loaded the block: at times after a later
// collapse, which it then undoes.
const asked = new Map<string, boolean>();

// Wait (up to 2 s) until the blocks show what was asked, re-reading them: else the
// late changes of a previous run overwrite this one's, or pop up once unmasked.
async function waitApplied(
  nodes: Parent[],
  read: () => Promise<Parent[]>,
): Promise<Parent[]> {
  const late = () =>
    nodes.some((n) => asked.has(n.uuid) && asked.get(n.uuid) !== n.collapsed);
  for (let i = 0; i < 20 && late(); i++) {
    await sleep(100);
    nodes = await read();
  }
  for (const n of nodes) asked.delete(n.uuid);
  return nodes;
}

// Top first, in steps of 1, 2, 4 then 8: the first changes reach the screen soon,
// the next ones go faster in bulk, and few wait in Logseq's queue when the next
// shortcut comes. Stops when superseded.
async function setCollapsed(
  nodes: Parent[],
  collapsed: boolean,
  ticket: number,
): Promise<void> {
  for (
    let i = 0, size = 1;
    i < nodes.length;
    i += size, size = Math.min(size * 2, 8)
  ) {
    if (ticket !== latest) return;
    await Promise.all(
      nodes.slice(i, i + size).map((n) => {
        n.collapsed = collapsed;
        asked.set(n.uuid, collapsed);
        return logseq.Editor.setBlockCollapsed(n.uuid, collapsed).catch((e) =>
          console.error("[expand-by-level] setBlockCollapsed error:", e),
        );
      }),
    );
  }
}

// While a run works, hide what lies deeper than the target level: Logseq applies
// each change with a delay on big pages, and blocks it expands or renders late
// must not show more levels than asked meanwhile. Afterwards, only the children of
// the blocks still to collapse stay hidden, so the user can expand any other.
function mask(selector: string | null): void {
  logseq.provideStyle({
    key: "expand-by-level-mask",
    // Not "": an empty style is ignored and would keep the previous mask.
    style: selector ? `${selector} { display: none !important; }` : "/* off */",
  });
}

const levelMask = (level: number) =>
  `#main-content-container ${".block-children-container ".repeat(level).trim()}`;

const blocksMask = (nodes: Parent[]) =>
  nodes
    .map(
      (n) =>
        `#main-content-container .ls-block[blockid="${n.uuid}"] > .block-children-container`,
    )
    .join(", ") || null;

type Wait = {
  patience: number;
  every: number;
  max?: number;
  maskTargets?: boolean;
};

// Logseq only collapses a block it has rendered (it reads its DOM element), and it
// renders blocks late: as they scroll into view, or a while after a big expand.
// Collapse the blocks at the target depth as they render; deeper ones get hidden
// with them. Check every `every` ms; stop once none is left, the run is
// superseded, nothing new renders for `patience` ms, or after `max` ms.
// The plugin iframe cannot read Logseq's DOM once installed (cross-origin): ask the host.
// shortcut: a block scrolled to after the watch ends keeps its state, press the shortcut again.
async function collapseShown(
  parents: Parent[],
  collapseDepth: number,
  ticket: number,
  { patience, every, max = Infinity, maskTargets = false }: Wait,
): Promise<void> {
  const end = Date.now() + max;
  let idleSince = Date.now();
  let masked = -1;
  while (ticket === latest && Date.now() < end) {
    const targets = parents.filter(
      (n) => !n.collapsed && n.depth === collapseDepth && isShown(n),
    );
    if (maskTargets && targets.length !== masked) {
      mask(blocksMask(targets));
      masked = targets.length;
    }
    if (targets.length === 0) return;
    const rendered = await Promise.all(
      targets.map((n) => logseq.UI.queryElementById(`ls-block-${n.uuid}`)),
    );
    const ready = targets.filter((_, i) => rendered[i]);
    if (ready.length === 0) {
      if (Date.now() - idleSince > patience) return;
      await sleep(every);
      continue;
    }
    await setCollapsed(ready, true, ticket);
    idleSince = Date.now();
  }
}

function isPage(entity: PageEntity | BlockEntity): entity is PageEntity {
  return typeof (entity as PageEntity).name === "string";
}

async function getRootBlocks(): Promise<BlockEntity[]> {
  const current = await logseq.Editor.getCurrentPage();

  // No DOM fallback here: on an empty page the DOM only holds linked references from other pages.
  if (current) {
    if (isPage(current)) {
      return (await logseq.Editor.getPageBlocksTree(current.name)) ?? [];
    }
    // Zoomed into a block: it is the top level, shown as level 1.
    const zoomed = await logseq.Editor.getBlock(current.uuid, {
      includeChildren: true,
    });
    return zoomed ? [zoomed] : [];
  }

  // Journals home: no current page, act on the journals it renders.
  // shortcut: checks the 30 most recent journals only (about a month of scrolling), raise it if users scroll further.
  const journals =
    (await logseq.DB.datascriptQuery<[number, string][]>(
      "[:find ?day ?uuid :where [?p :block/journal-day ?day] [?p :block/uuid ?uuid]]",
    )) ?? [];
  const recent = journals
    .sort((a, b) => b[0] - a[0])
    .slice(0, 30)
    .map(([, uuid]) => uuid);
  const shown = await Promise.all(
    recent.map((uuid) => logseq.UI.queryElementById(`ls-block-${uuid}`)),
  );
  const trees = await Promise.all(
    recent
      .filter((_, i) => shown[i])
      .map((uuid) => logseq.Editor.getPageBlocksTree(uuid)),
  );
  return trees.flatMap((tree) => tree ?? []);
}

// One run at a time, else fast key presses interleave their calls; a press that
// a newer one overtook while waiting is skipped.
let queue = Promise.resolve();
let latest = 0;
function onShortcut(level: number): void {
  const ticket = ++latest;
  mask(levelMask(level));
  queue = queue.then(() =>
    ticket === latest ? setBlocksVisibility(level, ticket) : undefined,
  );
}

async function setBlocksVisibility(
  level: number,
  ticket: number,
): Promise<void> {
  try {
    const collapseDepth = level - 1;
    const current = await logseq.Editor.getCurrentPage();
    const home = !current;
    const zoom = current && !isPage(current) ? current.uuid : null;
    if (zoom) await editZoomView(zoom);
    const seen = new Set<string>();
    const read = async (ids: Set<string>) =>
      collectParents((await getRootBlocks()).filter((b) => ids.has(b.uuid)));
    // The journals home renders more journals as the page gets shorter: handle
    // them too, until a pass brings no new one.
    do {
      const roots = (await getRootBlocks()).filter((b) => !seen.has(b.uuid));
      if (roots.length === 0) break;
      const ids = new Set(roots.map((b) => b.uuid));
      ids.forEach((uuid) => seen.add(uuid));
      const batch = await waitApplied(await collectParents(roots), () =>
        read(ids),
      );
      await dropStaleViewStates(batch);
      // The zoom view may not show the zoomed block's saved state: always set it.
      const top = batch.find((n) => n.uuid === zoom);
      if (top) top.collapsed = collapseDepth > 0;
      await collapseShown(batch, collapseDepth, ticket, {
        patience: 150,
        every: 50,
      });
      // Expanding does not need the block rendered.
      await setCollapsed(
        batch.filter((n) => n.collapsed && n.depth < collapseDepth),
        false,
        ticket,
      );
      // The expand shows blocks left expanded under a collapsed one: collapse those
      // on screen (the watch below takes the rest, under a narrower mask).
      await collapseShown(batch, collapseDepth, ticket, {
        patience: 1000,
        every: 50,
        max: 2000,
      });
    } while (home && ticket === latest);
    if (ticket !== latest) return;
    // Unmask once Logseq has applied the changes, not when it has answered.
    const parents = await waitApplied(await read(seen), () => read(seen));
    // Below the screen, blocks render as the user scrolls: keep collapsing them
    // until the next shortcut or navigation, or 10 s without scrolling.
    await collapseShown(parents, collapseDepth, ticket, {
      patience: 10_000,
      every: 100,
      maskTargets: true,
    });
    if (ticket === latest) mask(null);
  } catch (e) {
    console.error("[expand-by-level] Error:", e);
    if (ticket === latest) mask(null);
  }
}

logseq.ready(main).catch(console.error);
