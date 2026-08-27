import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Table, TableHead, TableRow, TableCellHead, TableCell } from "./table";

const meta = {
  title: "Components/Table",
  component: Table,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof Table>;

export default meta;
type Story = StoryObj<typeof meta>;

const ROWS = [
  { page: "Pricing engine", kind: "cluster", status: "published" },
  { page: "Ring-fencing", kind: "entity", status: "published" },
  { page: "Connector runtime", kind: "source_hierarchy", status: "draft" },
];

export const Default: Story = {
  render: () => (
    <Table>
      <TableHead>
        <TableRow>
          <TableCellHead>Page</TableCellHead>
          <TableCellHead>Kind</TableCellHead>
          <TableCellHead>Status</TableCellHead>
        </TableRow>
      </TableHead>
      {ROWS.map((row) => (
        <TableRow key={row.page}>
          <TableCell>{row.page}</TableCell>
          <TableCell>{row.kind}</TableCell>
          <TableCell>{row.status}</TableCell>
        </TableRow>
      ))}
    </Table>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Header row has exactly the 3 expected column labels, in order.
    const pageHeader = canvas.getByText("Page");
    const kindHeader = canvas.getByText("Kind");
    const statusHeader = canvas.getByText("Status");
    const headRowEl = pageHeader.parentElement!;
    await expect(headRowEl.children).toHaveLength(3);
    await expect(headRowEl.children[0]).toBe(pageHeader);
    await expect(headRowEl.children[1]).toBe(kindHeader);
    await expect(headRowEl.children[2]).toBe(statusHeader);

    // Exactly one data row per ROWS entry, each with its 3 cells in order
    // and matching that row's data.
    for (const row of ROWS) {
      const pageCell = canvas.getByText(row.page);
      const rowEl = pageCell.parentElement!;
      await expect(rowEl.children).toHaveLength(3);
      await expect(rowEl.children[0]).toHaveTextContent(row.page);
      await expect(rowEl.children[1]).toHaveTextContent(row.kind);
      await expect(rowEl.children[2]).toHaveTextContent(row.status);
    }

    // Table = 1 head + ROWS.length data rows, nothing more/less.
    const tableEl = headRowEl.parentElement!.parentElement!;
    await expect(tableEl.children).toHaveLength(1 + ROWS.length);
  },
};

const CHUNKS = [
  { page: "Pricing engine", updated: "2h ago", chunks: 128 },
  { page: "Ring-fencing", updated: "1d ago", chunks: 42 },
  { page: "Connector runtime", updated: "3d ago", chunks: 7 },
];

export const AlignedColumn: Story = {
  render: () => (
    <Table>
      <TableHead>
        <TableRow>
          <TableCellHead>Page</TableCellHead>
          <TableCellHead align="end">Updated</TableCellHead>
          <TableCellHead align="end">Chunks</TableCellHead>
        </TableRow>
      </TableHead>
      {CHUNKS.map((row) => (
        <TableRow key={row.page}>
          <TableCell>{row.page}</TableCell>
          <TableCell align="end">{row.updated}</TableCell>
          <TableCell align="end">{row.chunks}</TableCell>
        </TableRow>
      ))}
    </Table>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    // Unaligned "Page" column stays left-aligned; "end"-aligned columns
    // render right-aligned.
    await expect(getComputedStyle(canvas.getByText("Page")).textAlign).toBe("left");
    await expect(getComputedStyle(canvas.getByText("Updated")).textAlign).toBe("right");
    await expect(getComputedStyle(canvas.getByText("Chunks")).textAlign).toBe("right");

    for (const row of CHUNKS) {
      const pageCell = canvas.getByText(row.page);
      const rowEl = pageCell.parentElement!;
      await expect(rowEl.children).toHaveLength(3);
      await expect(rowEl.children[1]).toHaveTextContent(row.updated);
      await expect(rowEl.children[2]).toHaveTextContent(String(row.chunks));
      await expect(getComputedStyle(rowEl.children[1] as HTMLElement).textAlign).toBe("right");
      await expect(getComputedStyle(rowEl.children[2] as HTMLElement).textAlign).toBe("right");
    }
  },
};
