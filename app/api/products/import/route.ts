import { requireAdminUser } from "@/lib/admin";
import { hasAdminPermission, isToolAllowedForDivision } from "@/lib/admin-permissions";
import { DIVISION_BRAND } from "@/lib/divisions";
import {
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  buildTemplateWorkbook,
  parseImportFile,
  runProductImport,
  sanitizeImportRows,
} from "@/lib/product-import";

// Commits run in chunks from the browser; each one can still touch ~100
// products with several queries each.
export const maxDuration = 300;

// Plantilla de carga masiva de la línea activa: ?formato=xlsx (por defecto) o csv.
export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser("create", "edit");
    const format = new URL(request.url).searchParams.get("formato") === "csv" ? "csv" : "xlsx";
    const file = await buildTemplateWorkbook(admin.division, format);
    const name = `Plantilla_carga_${DIVISION_BRAND[admin.division].label.replace(/\s+/g, "_")}.${format}`;

    return new Response(new Uint8Array(file), {
      headers: {
        "Content-Type":
          format === "csv"
            ? "text/csv; charset=utf-8"
            : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// multipart con "archivo" → lee el archivo y devuelve la vista previa (no guarda).
// JSON { filas } → guarda esas filas (el navegador las envía por tandas).
export async function POST(request: Request) {
  try {
    const admin = await requireAdminUser("create", "edit");
    const permissions = {
      canCreate: true,
      canUpdate:
        isToolAllowedForDivision(admin.division, "edit") &&
        hasAdminPermission(admin.permissions, "edit", "edit"),
    };
    const contentType = request.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("archivo");
      if (!(file instanceof File)) {
        return Response.json({ error: "Selecciona un archivo." }, { status: 400 });
      }
      if (file.size > IMPORT_MAX_FILE_BYTES) {
        return Response.json({ error: "El archivo supera 4 MB. Divídelo en varios archivos." }, { status: 400 });
      }

      const parsed = await parseImportFile(Buffer.from(await file.arrayBuffer()), file.name, admin.division);
      const preview = await runProductImport(admin.division, parsed.filas, { dryRun: true, permissions });

      return Response.json({
        hoja: parsed.hoja,
        columnasReconocidas: parsed.columnasReconocidas,
        columnasIgnoradas: parsed.columnasIgnoradas,
        filas: parsed.filas,
        ...preview,
      });
    }

    const body = (await request.json().catch(() => null)) as { filas?: unknown } | null;
    const rows = sanitizeImportRows(body?.filas);
    if (rows.length === 0) {
      return Response.json({ error: "No hay filas para guardar." }, { status: 400 });
    }
    const result = await runProductImport(admin.division, rows, { dryRun: false, permissions });
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}

function errorResponse(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  const known: Record<string, [string, number]> = {
    UNAUTHORIZED: ["No autorizado.", 401],
    FORBIDDEN: ["Tu usuario no tiene permiso para crear productos.", 403],
    DATABASE_NOT_CONFIGURED: ["Configura la base de datos antes de cargar productos.", 500],
    UNSUPPORTED_FILE: ["Formato no admitido. Sube un archivo .xlsx o .csv.", 400],
    INVALID_FILE: ["No pudimos leer el archivo. Verifica que sea un Excel (.xlsx) válido.", 400],
    NO_HEADER: [
      "No encontramos los encabezados. La primera fila debe tener al menos la columna SKU y otra columna conocida (Nombre, Precio, Stock…). Descarga la plantilla para ver el formato.",
      400,
    ],
    TOO_MANY_ROWS: [`El archivo tiene más de ${IMPORT_MAX_ROWS.toLocaleString("es-CO")} filas. Divídelo en varios archivos.`, 400],
  };
  const [message, status] = known[code] ?? ["No fue posible procesar la carga de productos.", 500];
  if (!known[code]) console.error("[/api/products/import] error:", error);
  return Response.json({ error: message }, { status });
}
