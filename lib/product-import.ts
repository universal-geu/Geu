import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import { disponibilidades, type Disponibilidad, type ProductoEspecificacion } from "@/app/data/catalog";
import { prisma } from "@/lib/prisma";
import { DIVISION_BRAND, type DivisionName } from "@/lib/divisions";
import {
  createProduct,
  productRecordToMutationInput,
  updateProduct,
  type ProductMutationInput,
} from "@/lib/products";

// ---------------------------------------------------------------------------
// Carga masiva de productos desde un archivo plano (.xlsx o .csv).
//
// La llave de cada fila es el SKU:
// - SKU de un producto existente de la línea → se actualizan solo las celdas
//   que vienen con valor (una celda vacía deja el dato como estaba).
// - SKU de una variante (medida) existente → se actualiza esa variante.
// - SKU nuevo → se crea el producto. Varias filas nuevas con el mismo nombre y
//   la columna "Variante" llena se crean como un solo producto con medidas; si
//   ya existe un producto con ese nombre, las medidas se le agregan.
// ---------------------------------------------------------------------------

export const IMPORT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 5000;
export const IMPORT_INVENTORY_NOTE = "Carga masiva desde archivo";

type FieldKey =
  | "sku"
  | "nombre"
  | "variante"
  | "marca"
  | "categoria"
  | "subcategorias"
  | "categoriasMenores"
  | "oemReferencia"
  | "referenciasAlternas"
  | "precio"
  | "precioAnterior"
  | "stock"
  | "stockMinimo"
  | "disponibilidad"
  | "descripcion"
  | "aplicacion"
  | "compatibilidad"
  | "garantia"
  | "imagen"
  | "fichaTecnicaUrl"
  | "otrasEspecificaciones";

export type ImportRow = {
  /** Número de fila en el archivo, para los mensajes. */
  fila: number;
  campos: Partial<Record<FieldKey, string>>;
  especificaciones: Record<string, string>;
};

export type ParsedImportFile = {
  hoja?: string;
  columnasReconocidas: string[];
  columnasIgnoradas: string[];
  filas: ImportRow[];
};

export type ImportRowResult = {
  fila: number;
  sku: string;
  nombre: string;
  accion: "crear" | "actualizar" | "sin-cambios" | "error";
  cambios: string[];
  mensaje?: string;
};

export type ImportSummary = {
  crear: number;
  actualizar: number;
  sinCambios: number;
  errores: number;
};

const FIELD_LABELS: Record<FieldKey, string> = {
  sku: "SKU",
  nombre: "Nombre",
  variante: "Variante",
  marca: "Marca",
  categoria: "Categoría",
  subcategorias: "Subcategoría",
  categoriasMenores: "Categoría menor",
  oemReferencia: "Ref. OEM",
  referenciasAlternas: "Referencias alternas",
  precio: "Precio",
  precioAnterior: "Precio anterior",
  stock: "Stock",
  stockMinimo: "Stock mínimo",
  disponibilidad: "Disponibilidad",
  descripcion: "Descripción",
  aplicacion: "Aplicación del producto",
  compatibilidad: "Compatibilidad",
  garantia: "Garantía del producto",
  imagen: "Imagen (URL)",
  fichaTecnicaUrl: "Ficha técnica (URL)",
  otrasEspecificaciones: "Otras especificaciones",
};

// Columnas técnicas de cada línea (las mismas del inventario descargable).
export const DIVISION_SPEC_COLUMNS: Partial<Record<DivisionName, string[]>> = {
  Cauchos: ["Material", "Color", "Medidas", "Peso", "Características", "Aplicación", "Fabricante"],
  Import: ["Material", "Color", "Medidas", "Marca (ficha técnica)", "Voltaje", "Características"],
  Plastic: ["Material", "Color", "Medidas", "Proceso", "Características"],
  Energy: ["Capacidad", "Voltaje", "Potencia", "Vida útil", "Garantía", "Escalabilidad", "Seguridad", "Compatibilidad"],
};
const DEFAULT_SPEC_COLUMNS = ["Material", "Color", "Medidas", "Características"];

export function getSpecColumns(division: DivisionName) {
  return DIVISION_SPEC_COLUMNS[division] ?? DEFAULT_SPEC_COLUMNS;
}

// Etiqueta con la que se guarda en la ficha técnica una columna de la plantilla.
function specLabelFromColumn(column: string) {
  return column === "Marca (ficha técnica)" ? "Marca" : column;
}

export function normalizeHeader(value: string) {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const FIELD_ALIASES: Record<FieldKey, string[]> = {
  sku: ["sku", "codigo", "codigo sku", "cod", "referencia sku"],
  nombre: ["nombre", "producto", "nombre del producto", "nombre producto"],
  variante: ["variante", "medida variante", "presentacion"],
  marca: ["marca", "marca del producto"],
  categoria: ["categoria", "categoria principal"],
  subcategorias: ["subcategoria", "subcategorias"],
  categoriasMenores: ["categoria menor", "categorias menores"],
  oemReferencia: ["ref oem", "referencia oem", "oem"],
  referenciasAlternas: ["referencias alternas", "referencias alternativas", "referencia alterna"],
  precio: ["precio", "precio de venta", "precio venta", "valor unitario"],
  precioAnterior: ["precio anterior", "precio antes", "precio tachado"],
  stock: ["stock", "existencias", "unidades", "cantidad disponible"],
  stockMinimo: ["stock minimo", "minimo"],
  disponibilidad: ["disponibilidad"],
  descripcion: ["descripcion", "descripcion del producto"],
  aplicacion: ["aplicacion del producto", "aplicacion texto"],
  compatibilidad: ["compatibilidad"],
  garantia: ["garantia del producto", "garantia texto"],
  imagen: ["imagen", "imagen url", "url imagen", "foto"],
  fichaTecnicaUrl: ["ficha tecnica", "ficha tecnica url", "url ficha tecnica"],
  otrasEspecificaciones: ["otras especificaciones", "especificaciones"],
};

// Columnas calculadas del inventario descargable: se ignoran sin avisar.
const SILENT_IGNORED = new Set(
  ["#", "estado de stock", "valor inventario", "activo", "destacado", "tambien en", "actualizado"].map(normalizeHeader),
);

type ColumnTarget = { kind: "field"; key: FieldKey } | { kind: "spec"; label: string } | null;

function resolveColumn(header: string, division: DivisionName): ColumnTarget {
  const normalized = normalizeHeader(header);
  if (!normalized) return null;

  // Las columnas técnicas de la línea ganan sobre los campos con el mismo
  // nombre (p. ej. "Garantía" en Energy o "Aplicación" en Cauchos).
  for (const column of getSpecColumns(division)) {
    if (normalizeHeader(column) === normalized) return { kind: "spec", label: specLabelFromColumn(column) };
  }

  for (const [key, aliases] of Object.entries(FIELD_ALIASES) as Array<[FieldKey, string[]]>) {
    if (aliases.includes(normalized)) return { kind: "field", key };
  }

  // "Ficha: Dureza" / "Especificación: Dureza" → especificación libre.
  const specPrefix = header.match(/^\s*(ficha|especificaci[oó]n|spec)\s*[:\-]\s*(.+)$/i);
  if (specPrefix) return { kind: "spec", label: specPrefix[2].trim() };

  // Cualquier columna técnica conocida de otra línea también se acepta.
  for (const columns of Object.values(DIVISION_SPEC_COLUMNS)) {
    for (const column of columns ?? []) {
      if (normalizeHeader(column) === normalized) return { kind: "spec", label: specLabelFromColumn(column) };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Lectura del archivo
// ---------------------------------------------------------------------------

type Grid = Array<{ fila: number; celdas: string[]; formulaEnSku?: boolean[] }>;

function cellToText(value: ExcelJS.CellValue): { text: string; isFormula: boolean } {
  if (value === null || value === undefined) return { text: "", isFormula: false };
  if (typeof value === "number") return { text: String(value), isFormula: false };
  if (typeof value === "string") return { text: value, isFormula: false };
  if (typeof value === "boolean") return { text: value ? "Sí" : "No", isFormula: false };
  if (value instanceof Date) return { text: value.toISOString().slice(0, 10), isFormula: false };
  if (typeof value === "object") {
    if ("formula" in value || "sharedFormula" in value) {
      const result = (value as { result?: ExcelJS.CellValue }).result;
      return { text: cellToText(result ?? null).text, isFormula: true };
    }
    if ("richText" in value) {
      return { text: value.richText.map((part) => part.text).join(""), isFormula: false };
    }
    if ("hyperlink" in value) {
      const link = value as { text?: unknown; hyperlink: string };
      return { text: typeof link.text === "string" ? link.text : link.hyperlink, isFormula: false };
    }
    if ("error" in value) return { text: "", isFormula: false };
  }
  return { text: String(value), isFormula: false };
}

function decodeText(buffer: Buffer) {
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
  // Excel en Windows guarda los CSV en Windows-1252: si UTF-8 deja símbolos
  // de reemplazo, se vuelve a leer con esa codificación.
  if (utf8.includes("�")) {
    return new TextDecoder("windows-1252").decode(buffer);
  }
  return utf8.replace(/^﻿/, "");
}

function parseCsv(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const counts = [";", ",", "\t"].map((delimiter) => ({
    delimiter,
    count: firstLine.split(delimiter).length,
  }));
  const delimiter = counts.sort((a, b) => b.count - a.count)[0].delimiter;

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') inQuotes = true;
    else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function findHeaderRow(grid: Grid, division: DivisionName) {
  for (let index = 0; index < Math.min(grid.length, 15); index += 1) {
    const targets = grid[index].celdas.map((cell) => resolveColumn(cell, division));
    const hasSku = targets.some((target) => target?.kind === "field" && target.key === "sku");
    const recognized = targets.filter(Boolean).length;
    if (hasSku && recognized >= 2) return index;
  }
  return -1;
}

function rowToGridLine(values: unknown, fila: number): Grid[number] {
  const list = Array.isArray(values) ? values : [];
  const celdas: string[] = [];
  const formulaEnSku: boolean[] = [];
  for (let col = 1; col < list.length; col += 1) {
    const { text, isFormula } = cellToText(list[col] as ExcelJS.CellValue);
    celdas.push(text);
    formulaEnSku.push(isFormula);
  }
  return { fila, celdas, formulaEnSku };
}

// exceljs tiene dos lectores y cada uno falla con cierto tipo de archivo: el
// normal no abre libros con imágenes (como el inventario descargado, que trae
// logos) y el de streaming no abre libros cuyo workbook.xml va después de las
// hojas dentro del zip. Se intenta el normal y, si falla, el de streaming.
async function readWorkbookGrids(buffer: Buffer) {
  try {
    return await readWorkbookGridsInMemory(buffer);
  } catch {
    return await readWorkbookGridsStreaming(buffer);
  }
}

async function readWorkbookGridsInMemory(buffer: Buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  return workbook.worksheets.map((sheet) => {
    const grid: Grid = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => grid.push(rowToGridLine(row.values, rowNumber)));
    return { name: sheet.name, grid };
  });
}

async function readWorkbookGridsStreaming(buffer: Buffer) {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buffer), {
    sharedStrings: "cache",
    hyperlinks: "ignore",
    styles: "ignore",
    worksheets: "emit",
    entries: "emit",
  });
  const sheets: Array<{ id: number; name: string; grid: Grid }> = [];
  for await (const worksheet of reader) {
    const grid: Grid = [];
    for await (const row of worksheet) {
      grid.push(rowToGridLine(row.values, row.number));
    }
    const id = Number((worksheet as unknown as { id: number }).id);
    sheets.push({ id, name: (worksheet as unknown as { name?: string }).name || "", grid });
  }

  // exceljs no siempre resuelve el nombre real de la hoja (p. ej. cuando el
  // libro usa rutas absolutas en sus relaciones); se busca en workbook.xml.
  const internals = reader as unknown as {
    model?: { sheets?: Array<{ name: string; rId: string }> };
    workbookRels?: Array<{ Id: string; Target: string }>;
  };
  for (const sheet of sheets) {
    const rel = internals.workbookRels?.find((item) => item.Target.endsWith(`worksheets/sheet${sheet.id}.xml`));
    const named = rel && internals.model?.sheets?.find((item) => item.rId === rel.Id);
    if (named) sheet.name = named.name;
  }
  return sheets;
}

export async function parseImportFile(
  buffer: Buffer,
  fileName: string,
  division: DivisionName,
): Promise<ParsedImportFile> {
  const isCsv = /\.(csv|txt)$/i.test(fileName);
  const isXlsx = /\.xlsx$/i.test(fileName);
  if (!isCsv && !isXlsx) throw new Error("UNSUPPORTED_FILE");

  let sheets: Array<{ name?: string; grid: Grid }>;
  if (isCsv) {
    const rows = parseCsv(decodeText(buffer));
    sheets = [{ grid: rows.map((celdas, index) => ({ fila: index + 1, celdas })) }];
  } else {
    try {
      sheets = await readWorkbookGrids(buffer);
    } catch (error) {
      console.error("[product-import] no se pudo leer el Excel", error);
      throw new Error("INVALID_FILE");
    }
  }

  // Si el libro tiene varias hojas (p. ej. el inventario descargado), se usa
  // la de la línea activa; si no, la primera que tenga encabezados.
  const brandLabel = normalizeHeader(DIVISION_BRAND[division].label);
  const ordered = [
    ...sheets.filter((sheet) => sheet.name && normalizeHeader(sheet.name) === brandLabel),
    ...sheets.filter((sheet) => !sheet.name || normalizeHeader(sheet.name) !== brandLabel),
  ];

  for (const sheet of ordered) {
    const headerIndex = findHeaderRow(sheet.grid, division);
    if (headerIndex < 0) continue;

    const headers = sheet.grid[headerIndex].celdas.map((cell) => cell.trim());
    const targets = headers.map((header) => resolveColumn(header, division));
    const skuColumn = targets.findIndex((target) => target?.kind === "field" && target.key === "sku");
    const columnasReconocidas: string[] = [];
    const columnasIgnoradas: string[] = [];
    headers.forEach((header, index) => {
      if (!header) return;
      if (targets[index]) columnasReconocidas.push(header);
      else if (!SILENT_IGNORED.has(normalizeHeader(header))) columnasIgnoradas.push(header);
    });

    const filas: ImportRow[] = [];
    for (const line of sheet.grid.slice(headerIndex + 1)) {
      // La fila de totales del inventario descargado tiene una fórmula en SKU.
      if (line.formulaEnSku?.[skuColumn]) continue;
      if (line.celdas.every((cell) => !cell.trim())) continue;

      const row: ImportRow = { fila: line.fila, campos: {}, especificaciones: {} };
      targets.forEach((target, index) => {
        const value = (line.celdas[index] ?? "").trim();
        if (!target || !value) return;
        if (target.kind === "field") row.campos[target.key] = value;
        else row.especificaciones[target.label] = value;
      });
      filas.push(row);
      if (filas.length > IMPORT_MAX_ROWS) throw new Error("TOO_MANY_ROWS");
    }

    return { hoja: sheet.name, columnasReconocidas, columnasIgnoradas, filas };
  }

  throw new Error("NO_HEADER");
}

// Filas que vuelven del navegador para guardarse: se tratan como datos no
// confiables y se reconstruyen campo por campo.
export function sanitizeImportRows(value: unknown): ImportRow[] {
  if (!Array.isArray(value)) return [];
  const fieldKeys = new Set(Object.keys(FIELD_LABELS));
  const result: ImportRow[] = [];
  for (const item of value.slice(0, IMPORT_MAX_ROWS)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { fila?: unknown; campos?: unknown; especificaciones?: unknown };
    const row: ImportRow = {
      fila: typeof raw.fila === "number" && Number.isFinite(raw.fila) ? Math.round(raw.fila) : 0,
      campos: {},
      especificaciones: {},
    };
    if (raw.campos && typeof raw.campos === "object") {
      for (const [key, fieldValue] of Object.entries(raw.campos)) {
        if (fieldKeys.has(key) && typeof fieldValue === "string" && fieldValue.trim()) {
          row.campos[key as FieldKey] = fieldValue.trim().slice(0, 5000);
        }
      }
    }
    if (raw.especificaciones && typeof raw.especificaciones === "object") {
      for (const [label, specValue] of Object.entries(raw.especificaciones).slice(0, 40)) {
        if (typeof specValue === "string" && specValue.trim() && label.trim()) {
          row.especificaciones[label.trim().slice(0, 80)] = specValue.trim().slice(0, 2000);
        }
      }
    }
    result.push(row);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Interpretación de valores
// ---------------------------------------------------------------------------

/** "$ 1.234.567", "1,234,567", "1234567.00", "12.5" → número. */
export function parseNumber(value: string): number | null {
  let text = value.replace(/[^\d.,-]/g, "");
  if (!text || !/\d/.test(text)) return null;
  const lastDot = text.lastIndexOf(".");
  const lastComma = text.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    // El separador que aparece de último es el decimal.
    text = lastComma > lastDot ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  } else if (lastComma >= 0) {
    text = /^-?\d{1,3}(,\d{3})+$/.test(text) ? text.replace(/,/g, "") : text.replace(",", ".");
  } else if (lastDot >= 0 && /^-?\d{1,3}(\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, "");
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function splitList(value: string) {
  return value
    .split(/[,;|]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseDisponibilidad(value: string): Disponibilidad | null {
  const normalized = normalizeHeader(value);
  return disponibilidades.find((option) => normalizeHeader(option) === normalized) ?? null;
}

function parseOtherSpecs(value: string): ProductoEspecificacion[] {
  return value
    .split(/[;\n]/)
    .map((part) => {
      const index = part.indexOf(":");
      if (index <= 0) return null;
      const etiqueta = part.slice(0, index).trim();
      const valor = part.slice(index + 1).trim();
      return etiqueta && valor ? { etiqueta, valor } : null;
    })
    .filter((item): item is ProductoEspecificacion => Boolean(item));
}

// "Medida"/"Medidas", "Característica"/"Caracteristicas", "Color"/"Colores"
// son la misma etiqueta de ficha técnica.
function sameLabel(a: string, b: string) {
  const key = (value: string) => normalizeHeader(value).replace(/(es|s)$/, "");
  return key(a) === key(b);
}

// "Caucho." y "Caucho" son el mismo valor: no cuenta como cambio.
function sameSpecValue(a: string, b: string) {
  const clean = (value: string) => value.trim().replace(/[.\s]+$/, "");
  return clean(a) === clean(b);
}

function mergeSpecs(current: ProductoEspecificacion[], incoming: ProductoEspecificacion[]) {
  const next = current.map((spec) => ({ ...spec }));
  for (const spec of incoming) {
    const existing = next.find((item) => sameLabel(item.etiqueta, spec.etiqueta));
    if (!existing) next.push(spec);
    else if (!sameSpecValue(existing.valor, spec.valor)) existing.valor = spec.valor;
  }
  return next;
}

function rowSpecs(row: ImportRow): ProductoEspecificacion[] {
  const specs = Object.entries(row.especificaciones).map(([etiqueta, valor]) => ({ etiqueta, valor }));
  if (row.campos.otrasEspecificaciones) specs.push(...parseOtherSpecs(row.campos.otrasEspecificaciones));
  return specs;
}

const DEFAULT_OBSERVATION =
  "La imagen de este producto es de referencia visual y puede variar levemente frente a la versión final entregada.";

const money = (value: number) => `$${Math.round(value).toLocaleString("es-CO")}`;

// ---------------------------------------------------------------------------
// Plan y ejecución
// ---------------------------------------------------------------------------

type ExistingProduct = NonNullable<Awaited<ReturnType<typeof loadProductsBySku>>>[number];

async function loadProductsBySku(where: object) {
  return prisma!.product.findMany({ where, include: { variants: true } });
}

type ProductPlan = {
  kind: "update";
  product: ExistingProduct;
  input: ProductMutationInput;
  rows: number[];
} | {
  kind: "create";
  input: ProductMutationInput;
  rows: number[];
};

type RowState = ImportRowResult;

export type ImportPermissions = { canCreate: boolean; canUpdate: boolean };

export async function runProductImport(
  division: DivisionName,
  rows: ImportRow[],
  options: { dryRun: boolean; permissions: ImportPermissions },
): Promise<{ resultados: ImportRowResult[]; resumen: ImportSummary }> {
  if (!prisma) throw new Error("DATABASE_NOT_CONFIGURED");

  const results = new Map<number, RowState>();
  const rowResult = (row: ImportRow): RowState => {
    let state = results.get(row.fila);
    if (!state) {
      state = {
        fila: row.fila,
        sku: (row.campos.sku || "").toUpperCase(),
        nombre: row.campos.nombre || "",
        accion: "sin-cambios",
        cambios: [],
      };
      results.set(row.fila, state);
    }
    return state;
  };
  const fail = (row: ImportRow, message: string) => {
    const state = rowResult(row);
    state.accion = "error";
    state.mensaje = message;
  };

  // Datos de referencia en pocas consultas.
  const skus = Array.from(new Set(rows.map((row) => (row.campos.sku || "").trim().toUpperCase()).filter(Boolean)));
  const [productsBySku, variantOwners, categories, divisionProducts] = await Promise.all([
    loadProductsBySku({ sku: { in: skus } }),
    prisma.productVariant.findMany({ where: { sku: { in: skus } }, select: { sku: true, productId: true } }),
    prisma.category.findMany({ where: { division }, select: { name: true } }),
    prisma.product.findMany({ where: { division }, select: { id: true, name: true } }),
  ]);
  const variantProducts = await loadProductsBySku({
    id: { in: Array.from(new Set(variantOwners.map((variant) => variant.productId))) },
  });
  const productBySku = new Map(productsBySku.map((product) => [product.sku!.toUpperCase(), product]));
  const productById = new Map([...productsBySku, ...variantProducts].map((product) => [product.id, product]));
  const variantOwnerBySku = new Map(variantOwners.map((variant) => [variant.sku.toUpperCase(), variant.productId]));
  const categoryNames = categories.map((category) => category.name);
  const productIdByName = new Map(divisionProducts.map((product) => [normalizeHeader(product.name), product.id]));

  const resolveCategory = (value: string) => {
    if (categoryNames.length === 0) return value.trim();
    return categoryNames.find((name) => normalizeHeader(name) === normalizeHeader(value)) ?? null;
  };

  const plans = new Map<string, ProductPlan>();
  const seenSkus = new Set<string>();
  const newVariantGroups = new Map<string, ProductPlan & { kind: "create" }>();

  const planForExisting = async (productId: string): Promise<(ProductPlan & { kind: "update" }) | null> => {
    const existing = plans.get(productId);
    if (existing && existing.kind === "update") return existing;
    let product = productById.get(productId);
    if (!product) {
      product = (await loadProductsBySku({ id: productId }))[0];
      if (!product) return null;
      productById.set(productId, product);
    }
    const plan: ProductPlan & { kind: "update" } = {
      kind: "update",
      product,
      input: productRecordToMutationInput(product),
      rows: [],
    };
    plans.set(productId, plan);
    return plan;
  };

  for (const row of rows) {
    const state = rowResult(row);
    const sku = (row.campos.sku || "").trim().toUpperCase();
    if (!sku) {
      fail(row, "Falta el SKU.");
      continue;
    }
    if (seenSkus.has(sku)) {
      fail(row, "Este SKU está repetido en el archivo; solo se tiene en cuenta la primera fila.");
      continue;
    }
    seenSkus.add(sku);

    const priceRaw = row.campos.precio !== undefined ? parseNumber(row.campos.precio) : undefined;
    const previousPriceRaw = row.campos.precioAnterior !== undefined ? parseNumber(row.campos.precioAnterior) : undefined;
    const stockRaw = row.campos.stock !== undefined ? parseNumber(row.campos.stock) : undefined;
    const minimumStockRaw = row.campos.stockMinimo !== undefined ? parseNumber(row.campos.stockMinimo) : undefined;
    const availability = row.campos.disponibilidad !== undefined ? parseDisponibilidad(row.campos.disponibilidad) : undefined;
    const category = row.campos.categoria !== undefined ? resolveCategory(row.campos.categoria) : undefined;

    const problems: string[] = [];
    const price = priceRaw ?? undefined;
    const previousPrice = previousPriceRaw ?? undefined;
    const stock = stockRaw ?? undefined;
    const minimumStock = minimumStockRaw ?? undefined;
    if (priceRaw === null || (price !== undefined && price <= 0)) problems.push("el precio no es un número mayor que cero");
    if (previousPriceRaw === null) problems.push("el precio anterior no es un número");
    if (stockRaw === null || (stock !== undefined && stock < 0)) problems.push("el stock no es un número válido");
    if (minimumStockRaw === null || (minimumStock !== undefined && minimumStock < 0)) problems.push("el stock mínimo no es un número válido");
    if (availability === null) problems.push(`la disponibilidad debe ser: ${disponibilidades.join(", ")}`);
    if (category === null) problems.push(`la categoría "${row.campos.categoria}" no existe en esta línea`);
    if (problems.length) {
      fail(row, `Revisa la fila: ${problems.join("; ")}.`);
      continue;
    }

    const variantOwnerId = variantOwnerBySku.get(sku);
    const existingProduct = productBySku.get(sku);

    // ---- Actualizar una variante (medida) existente ----
    if (variantOwnerId) {
      const owner = productById.get(variantOwnerId);
      if (owner && owner.division !== division) {
        fail(row, `Este SKU pertenece a ${DIVISION_BRAND[owner.division].label}.`);
        continue;
      }
      if (!options.permissions.canUpdate) {
        fail(row, "Tu usuario no tiene permiso para editar productos.");
        continue;
      }
      const plan = await planForExisting(variantOwnerId);
      if (!plan) {
        fail(row, "No encontramos el producto de esta variante.");
        continue;
      }
      const variant = plan.input.variantes!.find((item) => item.sku.toUpperCase() === sku)!;
      state.nombre = state.nombre || plan.product.name;
      const effectivePrice = variant.precioValor ?? plan.product.price;
      if (price !== undefined && Math.round(price) !== effectivePrice) {
        state.cambios.push(`Precio: ${money(effectivePrice)} → ${money(price)}`);
        variant.precioValor = Math.round(price);
      }
      if (stock !== undefined && Math.round(stock) !== variant.stock) {
        state.cambios.push(`Stock: ${variant.stock} → ${Math.round(stock)}`);
        variant.stock = Math.round(stock);
      }
      if (row.campos.variante && row.campos.variante !== variant.medida) {
        state.cambios.push(`Variante: ${variant.medida} → ${row.campos.variante}`);
        variant.medida = row.campos.variante;
      }
      plan.rows.push(row.fila);
      state.accion = state.cambios.length ? "actualizar" : "sin-cambios";
      continue;
    }

    // ---- Actualizar un producto existente ----
    if (existingProduct) {
      if (existingProduct.division !== division) {
        fail(row, `Este SKU pertenece a ${DIVISION_BRAND[existingProduct.division].label}.`);
        continue;
      }
      if (!options.permissions.canUpdate) {
        fail(row, "Tu usuario no tiene permiso para editar productos.");
        continue;
      }
      const plan = (await planForExisting(existingProduct.id))!;
      const input = plan.input;
      const change = (label: string, before: string | number | undefined, after: string | number) => {
        if (String(before ?? "") !== String(after)) {
          const shown = before === undefined || before === "" ? "—" : before;
          state.cambios.push(`${label}: ${shown} → ${after}`);
        }
      };
      state.nombre = row.campos.nombre || existingProduct.name;

      if (row.campos.nombre) { change("Nombre", input.nombre, row.campos.nombre); input.nombre = row.campos.nombre; }
      if (row.campos.marca) { change("Marca", input.marca, row.campos.marca); input.marca = row.campos.marca; }
      if (category) { change("Categoría", input.categoria, category); input.categoria = category; }
      if (price !== undefined) {
        if (Math.round(price) !== input.precioValor) state.cambios.push(`Precio: ${money(input.precioValor)} → ${money(price)}`);
        input.precioValor = Math.round(price);
      }
      if (previousPrice !== undefined) {
        if (Math.round(previousPrice) !== input.precioAnteriorValor)
          state.cambios.push(`Precio anterior: ${money(input.precioAnteriorValor)} → ${money(previousPrice)}`);
        input.precioAnteriorValor = Math.round(previousPrice);
      }
      if (stock !== undefined) {
        if (input.variantes?.length) {
          state.cambios.push("Stock no aplicado: este producto maneja el stock por variante (usa el SKU de cada medida).");
        } else {
          change("Stock", input.stock, Math.round(stock));
          input.stock = Math.round(stock);
        }
      }
      if (minimumStock !== undefined) { change("Stock mínimo", input.stockMinimo, Math.round(minimumStock)); input.stockMinimo = Math.round(minimumStock); }
      if (availability) { change("Disponibilidad", input.disponibilidad, availability); input.disponibilidad = availability; }
      if (row.campos.subcategorias) {
        const list = splitList(row.campos.subcategorias);
        change("Subcategoría", (input.subcategorias || []).join(", "), list.join(", "));
        input.subcategorias = list;
      }
      if (row.campos.categoriasMenores) {
        const list = splitList(row.campos.categoriasMenores);
        change("Categoría menor", (input.categoriasMenores || []).join(", "), list.join(", "));
        input.categoriasMenores = list;
      }
      if (row.campos.oemReferencia) { change("Ref. OEM", input.oemReferencia, row.campos.oemReferencia); input.oemReferencia = row.campos.oemReferencia; }
      if (row.campos.referenciasAlternas) {
        const list = splitList(row.campos.referenciasAlternas);
        change("Referencias alternas", (input.referenciasAlternas || []).join(", "), list.join(", "));
        input.referenciasAlternas = list;
      }
      if (row.campos.compatibilidad) {
        const list = splitList(row.campos.compatibilidad);
        change("Compatibilidad", (input.compatibilidad || []).join(", "), list.join(", "));
        input.compatibilidad = list;
      }
      const textFields: Array<[FieldKey, "descripcion" | "aplicacion" | "garantia" | "imagen" | "fichaTecnicaUrl"]> = [
        ["descripcion", "descripcion"],
        ["aplicacion", "aplicacion"],
        ["garantia", "garantia"],
        ["imagen", "imagen"],
        ["fichaTecnicaUrl", "fichaTecnicaUrl"],
      ];
      for (const [field, key] of textFields) {
        const value = row.campos[field];
        if (!value) continue;
        if (value !== (input[key] || "")) state.cambios.push(`${FIELD_LABELS[field]} actualizada`);
        input[key] = value;
      }
      const specs = rowSpecs(row);
      if (specs.length) {
        const before = input.especificacionesTecnicas || [];
        const after = mergeSpecs(before, specs);
        for (const spec of specs) {
          const old = before.find((item) => sameLabel(item.etiqueta, spec.etiqueta));
          if (!old || !sameSpecValue(old.valor, spec.valor)) state.cambios.push(`${spec.etiqueta}: ${old?.valor || "—"} → ${spec.valor}`);
        }
        input.especificacionesTecnicas = after;
      }
      plan.rows.push(row.fila);
      state.accion = state.cambios.length ? "actualizar" : "sin-cambios";
      continue;
    }

    // ---- Crear ----
    if (!options.permissions.canCreate) {
      fail(row, "Tu usuario no tiene permiso para crear productos.");
      continue;
    }
    const variantLabel = row.campos.variante?.trim();
    const nameKey = normalizeHeader(row.campos.nombre || "");

    // Nueva medida de un producto que ya existe en la línea.
    if (variantLabel && nameKey && productIdByName.has(nameKey)) {
      if (!options.permissions.canUpdate) {
        fail(row, "Tu usuario no tiene permiso para editar productos.");
        continue;
      }
      const plan = (await planForExisting(productIdByName.get(nameKey)!))!;
      if (!plan.input.variantes?.length) {
        fail(row, `Ya existe "${plan.product.name}" sin medidas; usa un nombre distinto o su SKU para editarlo.`);
        continue;
      }
      if (plan.input.variantes.length >= 50) {
        fail(row, "Este producto ya tiene el máximo de 50 medidas.");
        continue;
      }
      plan.input.variantes.push({
        medida: variantLabel,
        sku,
        stock: Math.max(0, Math.round(stock ?? 0)),
        precioValor: price !== undefined ? Math.round(price) : undefined,
      });
      state.nombre = plan.product.name;
      state.cambios.push(`Nueva medida ${variantLabel} en "${plan.product.name}"`);
      plan.rows.push(row.fila);
      state.accion = "actualizar";
      continue;
    }

    const missing: string[] = [];
    if (!row.campos.nombre) missing.push("Nombre");
    if (!category) missing.push("Categoría");
    if (price === undefined) missing.push("Precio");
    if (missing.length) {
      fail(row, `Para crear el producto falta: ${missing.join(", ")}.`);
      continue;
    }

    // Filas nuevas con el mismo nombre y "Variante" → un producto con medidas.
    if (variantLabel) {
      const group = newVariantGroups.get(nameKey);
      if (group) {
        if (group.input.variantes!.length >= 50) {
          fail(row, "Un producto admite máximo 50 medidas.");
          continue;
        }
        group.input.variantes!.push({
          medida: variantLabel,
          sku,
          stock: Math.max(0, Math.round(stock ?? 0)),
          precioValor: Math.round(price!),
        });
        group.rows.push(row.fila);
        state.accion = "crear";
        state.cambios.push(`Medida ${variantLabel} de "${group.input.nombre}"`);
        continue;
      }
    }

    const specs = rowSpecs(row);
    const input: ProductMutationInput = {
      sku: variantLabel ? undefined : sku,
      nombre: row.campos.nombre!,
      marca: row.campos.marca || DIVISION_BRAND[division].label,
      categoria: category!,
      subcategorias: row.campos.subcategorias ? splitList(row.campos.subcategorias) : undefined,
      categoriasMenores: row.campos.categoriasMenores ? splitList(row.campos.categoriasMenores) : undefined,
      oemReferencia: row.campos.oemReferencia,
      referenciasAlternas: row.campos.referenciasAlternas ? splitList(row.campos.referenciasAlternas) : [],
      division,
      precioValor: Math.round(price!),
      precioAnteriorValor: Math.round(previousPrice ?? price!),
      stock: Math.max(0, Math.round(stock ?? 0)),
      stockMinimo: Math.max(0, Math.round(minimumStock ?? 3)),
      imagen: row.campos.imagen || "",
      disponibilidad: availability ?? "Entrega inmediata",
      descripcion: row.campos.descripcion,
      aplicacion: row.campos.aplicacion,
      compatibilidad: row.campos.compatibilidad ? splitList(row.campos.compatibilidad) : [],
      garantia: row.campos.garantia,
      fichaTecnicaUrl: row.campos.fichaTecnicaUrl,
      especificacionesTecnicas: mergeSpecs([{ etiqueta: "Observaciones", valor: DEFAULT_OBSERVATION }], specs),
      variantes: variantLabel
        ? [{ medida: variantLabel, sku, stock: Math.max(0, Math.round(stock ?? 0)), precioValor: Math.round(price!) }]
        : undefined,
      notaInventario: IMPORT_INVENTORY_NOTE,
    };
    const plan: ProductPlan & { kind: "create" } = { kind: "create", input, rows: [row.fila] };
    plans.set(`new:${sku}`, plan);
    if (variantLabel) newVariantGroups.set(nameKey, plan);
    state.accion = "crear";
    state.cambios.push(variantLabel ? `Producto nuevo con medida ${variantLabel}` : "Producto nuevo");
  }

  if (!options.dryRun) {
    for (const plan of plans.values()) {
      const planRows = plan.rows.map((fila) => results.get(fila)!);
      if (plan.kind === "update" && planRows.every((row) => row.accion !== "actualizar")) continue;
      try {
        if (plan.kind === "create") {
          await createProduct(plan.input);
        } else {
          await updateProduct(plan.product.slug, { ...plan.input, notaInventario: IMPORT_INVENTORY_NOTE });
        }
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const message =
          code === "DUPLICATE_SKU" || code === "DUPLICATE_VARIANT_SKU"
            ? "Ese SKU ya está en uso por otro producto."
            : code === "DUPLICATE_SLUG"
              ? "Ya existe un producto con ese nombre."
              : "No fue posible guardar este producto.";
        if (!code.startsWith("DUPLICATE")) console.error("[product-import] error guardando producto", error);
        for (const row of planRows) {
          if (row.accion === "crear" || row.accion === "actualizar") {
            row.accion = "error";
            row.mensaje = message;
          }
        }
      }
    }
  }

  const resultados = rows.map((row) => results.get(row.fila)!).filter(Boolean);
  const resumen: ImportSummary = { crear: 0, actualizar: 0, sinCambios: 0, errores: 0 };
  for (const result of resultados) {
    if (result.accion === "crear") resumen.crear += 1;
    else if (result.accion === "actualizar") resumen.actualizar += 1;
    else if (result.accion === "sin-cambios") resumen.sinCambios += 1;
    else resumen.errores += 1;
  }
  return { resultados, resumen };
}

// ---------------------------------------------------------------------------
// Plantilla descargable
// ---------------------------------------------------------------------------

export function getTemplateColumns(division: DivisionName) {
  const base: FieldKey[] = ["sku", "nombre", "variante", "marca", "categoria"];
  if (division === "Cauchos") base.push("subcategorias", "categoriasMenores");
  const head = [
    ...base.map((key) => FIELD_LABELS[key]),
    FIELD_LABELS.precio,
    FIELD_LABELS.precioAnterior,
    FIELD_LABELS.stock,
    FIELD_LABELS.stockMinimo,
    FIELD_LABELS.disponibilidad,
    FIELD_LABELS.oemReferencia,
    FIELD_LABELS.referenciasAlternas,
    ...getSpecColumns(division),
    FIELD_LABELS.otrasEspecificaciones,
    FIELD_LABELS.descripcion,
    FIELD_LABELS.imagen,
  ];
  return head;
}

export async function buildTemplateWorkbook(division: DivisionName, format: "xlsx" | "csv") {
  const brand = DIVISION_BRAND[division];
  const columns = getTemplateColumns(division);
  const categories = prisma
    ? (await prisma.category.findMany({ where: { division }, orderBy: { order: "asc" }, select: { name: true } })).map(
        (category) => category.name,
      )
    : [];
  const example: Record<string, string | number> = {
    SKU: "ABC-001",
    Nombre: "Producto de ejemplo",
    Marca: brand.label,
    Categoría: categories[0] ?? "",
    Precio: 25000,
    "Precio anterior": 30000,
    Stock: 10,
    "Stock mínimo": 3,
    Disponibilidad: "Entrega inmediata",
  };

  if (format === "csv") {
    const escape = (value: string | number) => {
      const text = String(value ?? "");
      return /[;"\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = [columns.map(escape).join(";"), columns.map((column) => escape(example[column] ?? "")).join(";")];
    return Buffer.from(`﻿${lines.join("\r\n")}\r\n`, "utf-8");
  }

  const accent = brand.accent.replace("#", "").toUpperCase();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Productos", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = columns.map((column) => ({
    header: column,
    key: column,
    width: ["Nombre", "Descripción", "Otras especificaciones", "Categoría"].includes(column) ? 34 : 16,
  }));
  const header = sheet.getRow(1);
  header.height = 28;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: division === "Energy" ? "FF1F1F1F" : "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: `FF${accent}` } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });
  sheet.addRow(example);
  for (const column of ["Precio", "Precio anterior"]) {
    sheet.getColumn(column).numFmt = '"$" #,##0';
  }
  // Listas desplegables en las primeras 1.000 filas.
  const lastRow = 1001;
  const availabilityCol = sheet.getColumn("Disponibilidad").letter;
  const categoryCol = sheet.getColumn("Categoría").letter;

  const lists = workbook.addWorksheet("Listas");
  lists.getColumn(1).values = ["Categorías", ...categories];
  lists.getColumn(2).values = ["Disponibilidad", ...disponibilidades];
  lists.getColumn(1).width = 50;
  lists.getColumn(2).width = 24;
  lists.getRow(1).font = { bold: true };
  for (let row = 2; row <= lastRow; row += 1) {
    sheet.getCell(`${availabilityCol}${row}`).dataValidation = {
      type: "list",
      allowBlank: true,
      formulae: [`Listas!$B$2:$B$${disponibilidades.length + 1}`],
    };
    if (categories.length) {
      sheet.getCell(`${categoryCol}${row}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Listas!$A$2:$A$${categories.length + 1}`],
      };
    }
  }

  const help = workbook.addWorksheet("Instrucciones");
  help.getColumn(1).width = 110;
  const lines = [
    `Carga masiva de productos · ${brand.label}`,
    "",
    "• Llena una fila por producto en la hoja \"Productos\". Puedes borrar la fila de ejemplo.",
    "• El SKU es la llave: si ya existe en esta línea, el producto se actualiza; si no existe, se crea.",
    "• Al actualizar, las celdas vacías no cambian nada. Solo se modifica lo que escribas.",
    "• Para crear un producto son obligatorios: SKU, Nombre, Categoría y Precio.",
    "• Productos con medidas: una fila por medida, con el mismo Nombre, la columna Variante llena y un SKU distinto en cada fila.",
    "• Para cambiar precio o stock de una medida existente, usa el SKU de esa medida.",
    "• Las columnas técnicas (Material, Color, Medidas…) se guardan en la ficha técnica del producto.",
    "• \"Otras especificaciones\" acepta varias así: Dureza: 70 Shore A; Temperatura: -20 a 80 °C",
    "• Subcategoría, Referencias alternas y Compatibilidad aceptan varios valores separados por coma.",
    `• Disponibilidad: ${disponibilidades.join(", ")}.`,
    "• Las imágenes se pueden indicar con una URL pública; si no, se usa el logo de la línea y luego se cambia desde Editar.",
    "• También puedes subir el inventario descargado del panel después de corregir precios o stock.",
    "• Si guardas como CSV, usa \"CSV UTF-8 (delimitado por comas)\" o separado por punto y coma.",
  ];
  lines.forEach((line, index) => {
    const cell = help.getCell(`A${index + 1}`);
    cell.value = line;
    if (index === 0) cell.font = { bold: true, size: 14, color: { argb: `FF${accent}` } };
    cell.alignment = { wrapText: true };
  });

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
