"use client";

import { useRef, useState } from "react";

// Ventana de carga masiva de productos desde un archivo .xlsx o .csv.
// Flujo: elegir archivo → vista previa (nada se guarda) → confirmar → se
// guarda por tandas mostrando el avance → resumen.

type ImportRow = {
  fila: number;
  campos: Record<string, string>;
  especificaciones: Record<string, string>;
};

type RowResult = {
  fila: number;
  sku: string;
  nombre: string;
  accion: "crear" | "actualizar" | "sin-cambios" | "error";
  cambios: string[];
  mensaje?: string;
};

type Summary = { crear: number; actualizar: number; sinCambios: number; errores: number };

type Preview = {
  nombreArchivo: string;
  hoja?: string;
  columnasReconocidas: string[];
  columnasIgnoradas: string[];
  filas: ImportRow[];
  resultados: RowResult[];
  resumen: Summary;
};

type Stage = "select" | "preview" | "saving" | "done";
type Filter = "todas" | RowResult["accion"];

const CHUNK_SIZE = 80;

// Debe coincidir con FIELD_ALIASES / DIVISION_SPEC_COLUMNS de lib/product-import.ts.
const RECOGNIZED_COLUMNS: Array<[string, string]> = [
  ["SKU", "SKU, Código, Cod, Código SKU, Referencia SKU"],
  ["Nombre", "Nombre, Producto, Nombre del producto"],
  ["Precio", "Precio, Precio de venta, Precio venta, Valor unitario"],
  ["Stock", "Stock, Existencias, Unidades, Cantidad disponible"],
  ["Categoría", "Categoría, Categoría principal"],
  ["Otros datos", "Marca, Variante, Precio anterior, Stock mínimo, Disponibilidad, Subcategoría, Categoría menor, Ref. OEM, Referencias alternas, Descripción, Compatibilidad, Imagen (URL), Ficha técnica (URL)"],
  ["Ficha técnica", "Material, Color, Medidas, Peso, Características, Voltaje, Potencia, Capacidad… y Otras especificaciones (Etiqueta: valor; Etiqueta: valor)"],
];

const ACTION_LABEL: Record<RowResult["accion"], string> = {
  crear: "Crear",
  actualizar: "Actualizar",
  "sin-cambios": "Sin cambios",
  error: "Error",
};

const ACTION_STYLE: Record<RowResult["accion"], string> = {
  crear: "bg-[#effaf2] text-[#1f6b39]",
  actualizar: "bg-[var(--admin-accent-soft)] text-[var(--admin-accent)]",
  "sin-cambios": "bg-slate-100 text-slate-600",
  error: "bg-[#fdecec] text-[#a61b1b]",
};

export default function ProductImportPanel({
  divisionLabel,
  onClose,
  onImported,
}: {
  divisionLabel: string;
  onClose: () => void;
  onImported: (summary: Summary) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<Stage>("select");
  const [error, setError] = useState("");
  const [isReading, setIsReading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [filter, setFilter] = useState<Filter>("todas");
  const [progress, setProgress] = useState(0);
  const [final, setFinal] = useState<{ resultados: RowResult[]; resumen: Summary } | null>(null);

  const results = final?.resultados ?? preview?.resultados ?? [];
  const summary = final?.resumen ?? preview?.resumen;
  const visible = filter === "todas" ? results : results.filter((row) => row.accion === filter);
  const toSave = preview
    ? preview.filas.filter((row) =>
        preview.resultados.some(
          (result) => result.fila === row.fila && (result.accion === "crear" || result.accion === "actualizar"),
        ),
      )
    : [];

  const readFile = async (file: File) => {
    setError("");
    if (!/\.(xlsx|csv|txt)$/i.test(file.name)) {
      setError("Formato no admitido. Sube un archivo .xlsx o .csv.");
      return;
    }
    setIsReading(true);
    try {
      const body = new FormData();
      body.append("archivo", file);
      const response = await fetch("/api/products/import", { method: "POST", body });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || "No fue posible leer el archivo.");
        return;
      }
      setPreview({ ...data, nombreArchivo: file.name });
      setFilter(data.resumen.errores > 0 ? "error" : "todas");
      setStage("preview");
    } catch {
      setError("No hubo conexión con el servidor. Intenta de nuevo.");
    } finally {
      setIsReading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const save = async () => {
    if (!preview || toSave.length === 0) return;
    setStage("saving");
    setProgress(0);
    setError("");

    const byRow = new Map(preview.resultados.map((result) => [result.fila, result]));
    // Las filas de un mismo producto (sus medidas) van en la misma tanda.
    const chunks: ImportRow[][] = [];
    let current: ImportRow[] = [];
    let lastName = "";
    for (const row of toSave) {
      const name = (row.campos.nombre || "").toLowerCase();
      if (current.length >= CHUNK_SIZE && name !== lastName) {
        chunks.push(current);
        current = [];
      }
      current.push(row);
      lastName = name;
    }
    if (current.length) chunks.push(current);

    let done = 0;
    for (const chunk of chunks) {
      try {
        const response = await fetch("/api/products/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filas: chunk }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "No fue posible guardar esta tanda.");
        for (const result of data.resultados as RowResult[]) byRow.set(result.fila, result);
      } catch (chunkError) {
        const message = chunkError instanceof Error ? chunkError.message : "No fue posible guardar esta tanda.";
        for (const row of chunk) {
          const previous = byRow.get(row.fila);
          byRow.set(row.fila, {
            fila: row.fila,
            sku: previous?.sku ?? row.campos.sku ?? "",
            nombre: previous?.nombre ?? row.campos.nombre ?? "",
            accion: "error",
            cambios: [],
            mensaje: message,
          });
        }
      }
      done += chunk.length;
      setProgress(Math.round((done / toSave.length) * 100));
    }

    const resultados = preview.resultados.map((result) => byRow.get(result.fila) ?? result);
    const resumen: Summary = { crear: 0, actualizar: 0, sinCambios: 0, errores: 0 };
    for (const result of resultados) {
      if (result.accion === "crear") resumen.crear += 1;
      else if (result.accion === "actualizar") resumen.actualizar += 1;
      else if (result.accion === "sin-cambios") resumen.sinCambios += 1;
      else resumen.errores += 1;
    }
    setFinal({ resultados, resumen });
    setFilter(resumen.errores > 0 ? "error" : "todas");
    setStage("done");
    onImported(resumen);
  };

  const reset = () => {
    setPreview(null);
    setFinal(null);
    setError("");
    setFilter("todas");
    setStage("select");
  };

  const downloadErrors = () => {
    const rows = results.filter((row) => row.accion === "error");
    const escape = (value: string | number) => {
      const text = String(value ?? "");
      return /[;"\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const csv = [
      ["Fila", "SKU", "Producto", "Error"].join(";"),
      ...rows.map((row) => [row.fila, row.sku, row.nombre, row.mensaje ?? ""].map(escape).join(";")),
    ].join("\r\n");
    const url = URL.createObjectURL(new Blob([`﻿${csv}\r\n`], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "errores_carga_productos.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  const canClose = stage !== "saving";

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/50 px-4 py-6 md:px-8"
      onClick={() => canClose && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label="Cargar productos desde archivo"
    >
      <div
        className="w-full max-w-5xl rounded-[1.75rem] border border-black/8 bg-white p-6 shadow-[0_30px_80px_rgba(2,6,23,0.25)] md:p-8"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.3em] text-[#8b8d91]">
              Carga masiva · {divisionLabel}
            </p>
            <h3 className="mt-2 text-2xl font-semibold tracking-[-0.03em] text-[#16384f] md:text-3xl">
              Cargar productos desde archivo
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={!canClose}
            className="rounded-full border border-black/10 px-4 py-2 text-sm font-semibold text-[#4f545a] transition-colors hover:bg-slate-50 disabled:opacity-40"
          >
            Cerrar
          </button>
        </div>

        {stage === "select" && (
          <div className="mt-6 space-y-5">
            <div className="rounded-2xl border border-black/8 bg-[#fafaf9] p-5 text-sm leading-6 text-[#4f545a]">
              <p className="font-semibold text-[#16384f]">¿Cómo funciona?</p>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                <li>El <strong>SKU</strong> es la llave: si ya existe en {divisionLabel}, el producto se actualiza; si no, se crea.</li>
                <li>Al actualizar, las celdas vacías no cambian nada. Solo se modifica lo que venga escrito.</li>
                <li>Para crear un producto se necesitan: SKU, Nombre, Categoría y Precio.</li>
                <li>
                  <strong>Puedes usar la plantilla o tu propio Excel.</strong> La primera fila debe tener los nombres
                  de las columnas, y una de ellas debe llamarse <strong>SKU</strong>.
                </li>
                <li>
                  <strong>Formatos .xlsx o .csv, máximo 4 MB.</strong> Si tu archivo es .xls, guárdalo como .xlsx.
                </li>
                <li>Antes de guardar verás una vista previa con lo que va a pasar en cada fila.</li>
              </ul>
              <details className="mt-3">
                <summary className="cursor-pointer font-semibold text-[var(--admin-accent)]">
                  Ver columnas que se reconocen
                </summary>
                <p className="mt-2 text-xs text-[#8b8d91]">
                  No importan las mayúsculas, las tildes ni el orden. Las columnas que no se reconocen se ignoran.
                </p>
                <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
                  {RECOGNIZED_COLUMNS.map(([field, names]) => (
                    <div key={field} className="contents">
                      <dt className="font-semibold text-[#16384f]">{field}</dt>
                      <dd className="mb-1 sm:mb-0">{names}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => window.location.assign("/api/products/import?formato=xlsx")}
                  className="rounded-full bg-[var(--admin-accent)] px-4 py-2 text-sm font-semibold text-white transition-opacity hover:opacity-90"
                >
                  Descargar plantilla Excel
                </button>
                <button
                  type="button"
                  onClick={() => window.location.assign("/api/products/import?formato=csv")}
                  className="rounded-full border border-black/10 bg-white px-4 py-2 text-sm font-semibold text-[#4f545a] transition-colors hover:bg-slate-50"
                >
                  Plantilla CSV
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              onDragOver={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setIsDragging(false);
                const file = event.dataTransfer.files?.[0];
                if (file) void readFile(file);
              }}
              disabled={isReading}
              className={`flex w-full flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-12 text-center transition-colors ${
                isDragging ? "border-[var(--admin-accent)] bg-[var(--admin-accent-soft)]" : "border-black/15 hover:bg-slate-50"
              }`}
            >
              <span className="text-3xl" aria-hidden>⬆</span>
              <span className="mt-3 text-base font-semibold text-[#16384f]">
                {isReading ? "Leyendo el archivo…" : "Arrastra aquí tu archivo o haz clic para elegirlo"}
              </span>
              <span className="mt-1 text-sm text-[#8b8d91]">Excel (.xlsx) o CSV · máximo 4 MB</span>
            </button>
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.csv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void readFile(file);
              }}
            />
          </div>
        )}

        {stage !== "select" && preview && summary && (
          <div className="mt-6 space-y-5">
            <p className="text-sm text-[#4f545a]">
              <strong>{preview.nombreArchivo}</strong>
              {preview.hoja ? ` · hoja "${preview.hoja}"` : ""} · {results.length.toLocaleString("es-CO")} filas
            </p>

            {stage === "done" && (
              <div className="rounded-2xl bg-[#effaf2] px-5 py-4 text-sm font-semibold text-[#1f6b39]">
                Carga terminada: {summary.crear} productos creados y {summary.actualizar} actualizados
                {summary.errores > 0 ? `; ${summary.errores} filas con error no se guardaron.` : "."}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {(
                [
                  ["crear", stage === "done" ? "Creados" : "Se crearán", summary.crear],
                  ["actualizar", stage === "done" ? "Actualizados" : "Se actualizarán", summary.actualizar],
                  ["sin-cambios", "Sin cambios", summary.sinCambios],
                  ["error", "Con error", summary.errores],
                ] as Array<[Filter, string, number]>
              ).map(([key, label, value]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(filter === key ? "todas" : key)}
                  className={`rounded-2xl border px-4 py-3 text-left transition-colors ${
                    filter === key ? "border-[var(--admin-accent)] bg-[var(--admin-accent-soft)]" : "border-black/8 hover:bg-slate-50"
                  }`}
                >
                  <p className="text-2xl font-semibold text-[#16384f]">{value.toLocaleString("es-CO")}</p>
                  <p className="text-xs font-medium text-[#8b8d91]">{label}</p>
                </button>
              ))}
            </div>

            {preview.columnasIgnoradas.length > 0 && stage === "preview" && (
              <p className="rounded-2xl bg-[#fff4e5] px-4 py-3 text-sm text-[#8a5300]">
                Estas columnas no se reconocieron y se ignorarán: {preview.columnasIgnoradas.join(", ")}.
              </p>
            )}

            {stage === "saving" && (
              <div>
                <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                  <div className="h-full rounded-full bg-[var(--admin-accent)] transition-all" style={{ width: `${progress}%` }} />
                </div>
                <p className="mt-2 text-sm text-[#4f545a]">Guardando… {progress}%. No cierres esta ventana.</p>
              </div>
            )}

            <div className="max-h-[48vh] overflow-auto rounded-2xl border border-black/8">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead className="sticky top-0 bg-[#fafaf9] text-xs uppercase tracking-[0.06em] text-[#8b8d91]">
                  <tr>
                    <th className="px-4 py-3">Fila</th>
                    <th className="px-4 py-3">SKU</th>
                    <th className="px-4 py-3">Producto</th>
                    <th className="px-4 py-3">Acción</th>
                    <th className="px-4 py-3">Detalle</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.slice(0, 500).map((row) => (
                    <tr key={row.fila} className="border-t border-black/5 align-top">
                      <td className="px-4 py-3 text-[#8b8d91]">{row.fila}</td>
                      <td className="px-4 py-3 font-mono text-xs">{row.sku || "—"}</td>
                      <td className="px-4 py-3 font-medium text-[#1f2328]">{row.nombre || "—"}</td>
                      <td className="px-4 py-3">
                        <span className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-bold ${ACTION_STYLE[row.accion]}`}>
                          {ACTION_LABEL[row.accion]}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[#4f545a]">
                        {row.mensaje ? <span className="text-[#a61b1b]">{row.mensaje}</span> : row.cambios.join(" · ") || "—"}
                      </td>
                    </tr>
                  ))}
                  {visible.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-[#8b8d91]">
                        No hay filas en este grupo.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {visible.length > 500 && (
                <p className="border-t border-black/5 px-4 py-3 text-xs text-[#8b8d91]">
                  Se muestran las primeras 500 de {visible.length.toLocaleString("es-CO")} filas.
                </p>
              )}
            </div>

            {error && <p className="text-sm font-medium text-[#a61b1b]">{error}</p>}

            <div className="flex flex-wrap items-center justify-end gap-2">
              {summary.errores > 0 && stage !== "saving" && (
                <button
                  type="button"
                  onClick={downloadErrors}
                  className="mr-auto rounded-full border border-black/10 px-4 py-2 text-sm font-semibold text-[#4f545a] hover:bg-slate-50"
                >
                  Descargar errores
                </button>
              )}
              {stage === "preview" && (
                <>
                  <button
                    type="button"
                    onClick={reset}
                    className="rounded-full border border-black/10 px-5 py-2 text-sm font-semibold text-[#4f545a] hover:bg-slate-50"
                  >
                    Elegir otro archivo
                  </button>
                  <button
                    type="button"
                    onClick={() => void save()}
                    disabled={toSave.length === 0}
                    className="rounded-full bg-[var(--admin-accent)] px-5 py-2 text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                  >
                    {toSave.length === 0
                      ? "No hay cambios para guardar"
                      : `Confirmar y guardar ${toSave.length.toLocaleString("es-CO")} filas`}
                  </button>
                </>
              )}
              {stage === "done" && (
                <>
                  <button
                    type="button"
                    onClick={reset}
                    className="rounded-full border border-black/10 px-5 py-2 text-sm font-semibold text-[#4f545a] hover:bg-slate-50"
                  >
                    Cargar otro archivo
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="rounded-full bg-[var(--admin-accent)] px-5 py-2 text-sm font-semibold text-white hover:opacity-90"
                  >
                    Listo
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {stage === "select" && error && <p className="mt-4 text-sm font-medium text-[#a61b1b]">{error}</p>}
      </div>
    </div>
  );
}
