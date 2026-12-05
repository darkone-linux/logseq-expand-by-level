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

// Logseq only collapses a block that is rendered (it reads its DOM element), and a
// child renders a frame after its parent expands: wait for it. The plugin iframe
// cannot read Logseq's DOM once installed (cross-origin), so ask the host.
// shortcut: gives up after 1 s, so blocks Logseq does not render (far down a very long page) keep their state.
async function waitRendered(uuids: string[]): Promise<void> {
  let missing = uuids;
  for (let i = 0; i < 20 && missing.length > 0; i++) {
    if (i > 0) await sleep(50);
    const shown = await Promise.all(
      missing.map((uuid) => logseq.UI.queryElementById(`ls-block-${uuid}`)),
    );
    missing = missing.filter((_, j) => !shown[j]);
  }
}

async function childrenOf(blocks: BlockEntity[]): Promise<BlockEntity[]> {
  const children = await Promise.all(
    blocks
      .flatMap((b) => b.children ?? [])
      .map((child) =>
        Array.isArray(child)
          ? logseq.Editor.getBlock(child[1], { includeChildren: true })
          : child,
      ),
  );
  return children.filter((b): b is BlockEntity => !!b?.uuid);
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
    const block = await logseq.Editor.getBlock(current.uuid, {
      includeChildren: true,
    });
    return block ? [block] : [];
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
  queue = queue.then(() =>
    ticket === latest ? setBlocksVisibility(level) : undefined,
  );
}

async function setBlocksVisibility(level: number): Promise<void> {
  try {
    const collapseDepth = level - 1;
    // Level by level: a block is collapsed only once every ancestor is expanded and rendered.
    let blocks = await getRootBlocks();
    for (let depth = 0; blocks.length > 0; depth++) {
      // Leaves cannot be collapsed: no call needed.
      const parents = blocks.filter((b) => b.children?.length);
      const collapse = depth >= collapseDepth;
      if (collapse) await waitRendered(parents.map((b) => b.uuid));
      await Promise.all(
        parents.map((b) =>
          logseq.Editor.setBlockCollapsed(b.uuid, collapse).catch((e) =>
            console.error("[expand-by-level] setBlockCollapsed error:", e),
          ),
        ),
      );
      // Descendants of a collapsed block are hidden: they keep their own state.
      if (collapse) break;
      blocks = await childrenOf(parents);
    }
  } catch (e) {
    console.error("[expand-by-level] Error:", e);
  }
}

logseq.ready(main).catch(console.error);
