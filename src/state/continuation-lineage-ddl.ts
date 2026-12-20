type SchemaDialect = "postgres" | "sqlite";

export function withoutContinuationLineageColumn(
  schema: string,
  dialect: SchemaDialect,
  table: string,
  column: string,
): string {
  const header =
    dialect === "postgres"
      ? `CREATE TABLE "${table}" (\n`
      : `CREATE TABLE IF NOT EXISTS ${table} (\n`;
  const start = schema.indexOf(header);
  if (start < 0) {
    return schema;
  }
  const missing = new Error(
    `Generated ${dialect} schema lacks ${table}.${column}; the pre-lineage layout cannot be rebuilt`,
  );
  if (schema.includes(header, start + header.length)) {
    throw missing;
  }
  const end = schema.indexOf("\n)", start);
  const line = schema.indexOf(
    dialect === "postgres" ? `\n  "${column}" ` : `\n  ${column} `,
    start,
  );
  if (end < 0 || line < 0 || line > end) {
    throw missing;
  }
  const lineEnd = schema.indexOf("\n", line + 1);
  if (schema[lineEnd - 1] === ",") {
    return schema.slice(0, line) + schema.slice(lineEnd);
  }
  if (lineEnd !== end || schema[line - 1] !== ",") {
    throw missing;
  }
  return schema.slice(0, line - 1) + schema.slice(lineEnd);
}
