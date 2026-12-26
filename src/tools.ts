import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { validateDocument } from '../../app/src/lib/validateDocument';
import { parseMermaidFlowchart } from '../../app/src/lib/mermaidImport';
import type { DrillFlowDocument } from '../../app/src/types';
import type { Config } from './config';
import { publishDocument, readDocument, type PublishResult } from './api';

/** The sentence every publish result ends with. An anonymous link is not a
 *  lesser version of an owned one, it is a different thing — unlisted,
 *  unrevocable, gone in 72 hours — and the agent has to be able to say so,
 *  with the exact moment when the API reports it. */
function ownership(result: PublishResult): string {
  if (result.owned) {
    return 'It belongs to your account: listed under Your account → My shared links, renameable, revocable, and it does not expire on its own.';
  }
  const when = result.expiresAt
    ? `at ${new Date(result.expiresAt * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC (72 hours from now)`
    : '72 hours from now';
  return `Published ANONYMOUSLY (no DRILLFLOW_TOKEN is configured): nobody owns this link, it cannot be listed or revoked, and it stops working ${when}. Tell the user, so they can save the diagram or publish it from a signed-in account instead.`;
}

function publishText(result: PublishResult, extra?: string): string {
  return [
    result.url,
    ownership(result),
    result.warnings.length
      ? `The document was incomplete and DrillFlow filled in: ${result.warnings.join(', ')}.`
      : '',
    extra ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });

/** B76: a diagram made to be presented. The look goes INTO the document
 *  (`presentation`, SPEC.md), so whoever opens the link presents it the way
 *  the agent built it; the reader still starts the talk with a click, since
 *  full screen needs one. */
const presentationInput = z
  .object({
    style: z
      .enum(['spotlight', 'reveal', 'plain'])
      .optional()
      .describe('reveal builds the picture up step by step (best for a story), spotlight dims what is not current, plain only moves the focus.'),
    notes: z
      .enum(['bar', 'off'])
      .optional()
      .describe('"bar" shows each step\'s node notes (the speaker notes) during the talk.'),
  })
  .optional()
  .describe(
    'Set this when the user asked for a presentation: the link then opens a diagram meant to be presented, in this look. Omit for an ordinary diagram.',
  );

type PresentationInput = z.infer<typeof presentationInput>;

function withPresentation(doc: DrillFlowDocument, p: PresentationInput): DrillFlowDocument {
  if (!p || (!p.style && !p.notes)) return doc;
  return { ...doc, presentation: { ...doc.presentation, ...p } };
}

/** What the agent tells the user about presenting a published presentation. */
function presentText(doc: DrillFlowDocument): string | undefined {
  if (!doc.presentation) return undefined;
  return 'To present it: open the link and press ▶ Present (full screen; arrow keys or a tap turn the page, Esc ends). Every level is walked step by step, and a step on a shape with a subflow continues inside it.';
}

const PRESENTATION_HELP =
  `For a PRESENTATION (the user asks for a talk, slides, a walkthrough to present): keep 3–7 steps per level and ` +
  `put details one level down in subflows (drilling in is the next slide); keep labels short and put what the ` +
  `presenter says into each node's "notes"; mark title, legend and frames "presentSkip": true; set a level's ` +
  `"presentOrder" (node ids; a nested list like ["a", ["b", "c"]] shows b and c as ONE step) when the arrows and ` +
  `the reading order do not already give the story's order; and ` +
  `pass "presentation" (style "reveal" is the usual choice, notes "bar" when the notes are written for the audience). `;

const PUBLIC_WARNING =
  'Publishing puts the diagram on a public read-only URL that anyone holding the link can open. Ask the user before publishing anything confidential.';

export function registerTools(server: McpServer, config: Config): void {
  server.registerTool(
    'publish_diagram',
    {
      title: 'Publish a DrillFlow diagram',
      description:
        `Publish a DrillFlow document and get back a shareable read-only link with working drill-down. ` +
        `The document format is documented at https://drillflow.de/en/format/. Leave x/y/w/h out and DrillFlow ` +
        `arranges every level itself. To show inside a subflow what enters and leaves it, give the parent edge an ` +
        `id and add a port node with "portOf": "<edge id>" wired to the step that handles it (see "Boundary ports"). ` +
        `To draw a box INSIDE another box on the same level, give the inner node "in": "<id of the outer node>" ` +
        `(see "Frames"); never fake it with coordinates. ` +
        PRESENTATION_HELP +
        `${PUBLIC_WARNING}`,
      inputSchema: {
        document: z
          .record(z.string(), z.unknown())
          .describe('A complete DrillFlow document object (id, title, rootDiagramId, diagrams).'),
        presentation: presentationInput,
      },
    },
    async ({ document, presentation }) => {
      // Validated HERE as well as by the API: the same check, but it names the
      // element and the field, where a 422 only says the body was refused.
      const doc = withPresentation(validateDocument(document) as DrillFlowDocument, presentation);
      return ok(publishText(await publishDocument(config, doc), presentText(doc)));
    },
  );

  server.registerTool(
    'publish_mermaid',
    {
      title: 'Publish a Mermaid flowchart as a DrillFlow diagram',
      description:
        `Convert a Mermaid flowchart into a DrillFlow diagram and publish it. Every \`subgraph\` becomes a real ` +
        `drill-down subflow you can navigate into — that is the point of using DrillFlow rather than a flat picture. ` +
        `Only flowcharts (\`flowchart\` / \`graph\`) are supported. Pass "presentation" when the user wants to ` +
        `present it; Mermaid carries no speaker notes or step order, so for a presentation with notes use ` +
        `publish_diagram. ${PUBLIC_WARNING}`,
      inputSchema: {
        mermaid: z.string().min(1).describe('The Mermaid flowchart source.'),
        title: z.string().optional().describe('Document title; defaults to "Imported".'),
        routeLongEdges: z
          .boolean()
          .optional()
          .describe('Route connections that skip several levels around the shapes. Default true.'),
        presentation: presentationInput,
      },
    },
    async ({ mermaid, title, routeLongEdges, presentation }) => {
      const { document, droppedEdges } = parseMermaidFlowchart(mermaid, {
        title,
        route: routeLongEdges ?? true,
      });
      const doc = withPresentation(validateDocument(document) as DrillFlowDocument, presentation);
      const result = await publishDocument(config, doc);
      const dropped = droppedEdges
        ? `${droppedEdges} link${droppedEdges === 1 ? '' : 's'} crossed subflow boundaries in a way DrillFlow cannot draw and ${droppedEdges === 1 ? 'was' : 'were'} skipped.`
        : '';
      return ok(publishText(result, [dropped, presentText(doc)].filter(Boolean).join('\n\n') || undefined));
    },
  );

  server.registerTool(
    'read_diagram',
    {
      title: 'Read a published DrillFlow diagram',
      description:
        'Fetch a published diagram as its DrillFlow document, so it can be inspected or extended. ' +
        'Takes a share URL, a /view/@handle/name address, or the 8-character slug.',
      inputSchema: {
        link: z.string().min(1).describe('Share URL, @handle/name address, or slug.'),
        password: z
          .string()
          .optional()
          .describe('Required only for a password-protected link.'),
      },
    },
    async ({ link, password }) => {
      const { document, allowCopy } = await readDocument(config, link, password);
      const note = allowCopy
        ? ''
        : '\n\nThe owner asked that this diagram not be taken away as a document. Treat it as read-only material and do not republish it as your own.';
      return ok(JSON.stringify(document, null, 2) + note);
    },
  );
}
