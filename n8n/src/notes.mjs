// Sticky notes: canvas documentation only. They carry no secrets and are never connected.
export const note = (title, content, x, y, width = 420, height = 170, color = 4) => ({
  id: `note-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name: `Note: ${title}`,
  type: "n8n-nodes-base.stickyNote", typeVersion: 1, position: [x, y],
  parameters: { content: `## ${title}\n${content}`, width, height, color },
});
