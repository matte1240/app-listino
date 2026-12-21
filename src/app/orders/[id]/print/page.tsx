"use client";

import Image from "next/image";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import SegmentedTabs from "@/components/SegmentedTabs";
import { useAuth } from "@/lib/auth-context";
import { cn } from "@/lib/utils";
import { getLineType } from "@/lib/order-lines";
import { calculateOrderDiscountedTotal, formatSconto, getLineTotal, roundToCents } from "@/lib/order-totals";
import type { Anagrafica, Order, OrderHistoryItem, Quotation } from "@/types";

const VAT_RATE = 0.22;
// Spazio del corpo tabella: la riga dei totali è alta 11mm (etichette su una riga), il riempitivo arriva a fondo pagina.
const TABLE_BODY_AVAILABLE_MM = 137;
const MIN_FILLER_ROW_MM = 0;

function formatDate(iso: string) {
  if (!iso) return "-";
  return new Date(iso.includes("T") ? iso : `${iso}T00:00:00`).toLocaleDateString("it-IT");
}

function formatCurrency(value: number) {
  return value.toLocaleString("it-IT", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatUnitPrice(value: number) {
  return value.toLocaleString("it-IT", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
}

function displayDiscount(item: OrderHistoryItem) {
  return item.sconto ? formatSconto(item.sconto) : "*";
}

function estimateWrappedLines(value: string, charsPerLine: number) {
  const lines = value.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return 1;
  return lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
}

// Le stime seguono il CSS della tabella (padding 0.9mm sopra/sotto, interlinea ~4.1mm) per chiudere a fondo pagina.
// Le note occupano la sola colonna Descrizione, quindi vanno a capo come le descrizioni articolo.
function estimateItemRowHeightMm(item: OrderHistoryItem) {
  const descriptionLines = estimateWrappedLines(item.descrizione, 46);
  const codeLines = getLineType(item) === "commento" ? 1 : estimateWrappedLines(item.codice, 22);
  const visibleLines = Math.max(descriptionLines, codeLines, 1);
  return 1.8 + visibleLines * 4.1;
}

function estimateNotesRowHeightMm(note: string) {
  if (!note.trim()) return 0;
  return 4.7 + (1 + estimateWrappedLines(note, 46)) * 4.1;
}

function orderFillerHeightMm(order: Order) {
  const rowsHeight = order.items.reduce(
    (sum, item) => sum + estimateItemRowHeightMm(item),
    0
  );
  return Math.max(MIN_FILLER_ROW_MM, TABLE_BODY_AVAILABLE_MM - rowsHeight - estimateNotesRowHeightMm(order.note));
}

/**
 * Anteprima del foglio A4: sugli schermi stretti viene rimpicciolito per stare tutto in larghezza,
 * con la possibilità di tornare al 100% scorrendo di lato. In stampa resta sempre 1:1.
 */
function SheetPreview({ children }: { children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ available: 0, width: 0, height: 0 });
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");

  // Misura prima del paint, così il foglio non compare per un attimo a grandezza naturale.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const sheet = sheetRef.current;
    if (!frame || !sheet) return;
    const update = () =>
      setSize({ available: frame.clientWidth, width: sheet.offsetWidth, height: sheet.offsetHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    observer.observe(sheet);
    return () => observer.disconnect();
  }, []);

  const fitScale = size.available && size.width ? Math.min(1, size.available / size.width) : 1;
  // Si adatta appena il foglio non entra; la scelta Adatta/100% compare solo se la riduzione è percepibile.
  const needsScale = fitScale < 1;
  const showToggle = fitScale < 0.95;
  const scale = needsScale && (zoom === "fit" || !showToggle) ? fitScale : 1;

  return (
    <>
      {showToggle && (
        <div className="no-print mb-3 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">Anteprima ridotta: il PDF resta in formato A4.</p>
          <SegmentedTabs
            className="w-40 shrink-0"
            options={[
              { value: "fit", label: "Adatta" },
              { value: "actual", label: "100%" },
            ]}
            value={zoom}
            onChange={setZoom}
          />
        </div>
      )}
      <div ref={frameRef} className={cn("sheet-frame", showToggle && zoom === "actual" && "overflow-x-auto")}>
        <div
          className="sheet-viewport"
          style={size.width ? { width: size.width * scale, height: size.height * scale } : undefined}
        >
          <section
            ref={sheetRef}
            className="metodo-sheet shadow-sm"
            style={scale < 1 ? { transform: `scale(${scale})` } : undefined}
          >
            {children}
          </section>
        </div>
      </div>
    </>
  );
}

export default function OrderPrintPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const [order, setOrder] = useState<Order | null>(null);
  const [quotationNumero, setQuotationNumero] = useState<string | null>(null);
  const [customer, setCustomer] = useState<Anagrafica | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [user, authLoading, router]);

  useEffect(() => {
    if (!params?.id || authLoading || !user) return;
    let ignore = false;

    fetch(`/api/orders/${params.id}`, { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error("Ordine non trovato");
        return res.json();
      })
      .then((data) => {
        if (ignore) return;
        const loadedOrder = data.order as Order;
        setOrder(loadedOrder);

        if (loadedOrder.clienteId) {
          fetch(`/api/anagrafiche/${loadedOrder.clienteId}`, { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .then((customerData) => {
              if (!ignore && customerData?.anagrafica) setCustomer(customerData.anagrafica as Anagrafica);
            })
            .catch(() => {});
        }

        if (loadedOrder.quotationId) {
          fetch(`/api/quotations/${loadedOrder.quotationId}`, { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .then((quotationData) => {
              const linked = quotationData?.quotation as Quotation | undefined;
              if (!ignore && linked?.numero) setQuotationNumero(linked.numero);
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (!ignore) setError(err.message);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });

    return () => {
      ignore = true;
    };
  }, [params?.id, authLoading, user]);

  const total = useMemo(() => (order ? calculateOrderDiscountedTotal(order.items) : 0), [order]);
  const vatTotal = useMemo(() => roundToCents(total * VAT_RATE), [total]);
  const documentTotal = useMemo(() => roundToCents(total + vatTotal), [total, vatTotal]);
  const fillerHeightMm = useMemo(() => (order ? orderFillerHeightMm(order) : 0), [order]);

  if (authLoading || loading) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <p className="text-muted-foreground">Caricamento...</p>
      </div>
    );
  }

  if (error || !order) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <p className="text-destructive">{error ?? "Ordine non trovato"}</p>
      </div>
    );
  }

  // La conferma d'ordine esiste solo per ordini effettivamente inviati: bozze, ordini in approvazione e annullati non la hanno.
  if (order.status === "bozza" || order.status === "in_approvazione" || order.status === "annullato") {
    const message =
      order.status === "annullato"
        ? "L'ordine è stato annullato: la conferma d'ordine non è disponibile."
        : order.status === "in_approvazione"
          ? "L'ordine contiene sconti liberi ed è in attesa di approvazione di un amministratore. La conferma d'ordine sarà disponibile dopo l'approvazione."
          : "L'ordine è ancora una bozza: la conferma d'ordine sarà disponibile dopo l'invio.";
    return (
      <div className="min-h-dvh flex items-center justify-center px-4">
        <div className="max-w-md w-full rounded-2xl border border-orange-200 bg-orange-50 p-5 text-center flex flex-col gap-3">
          <h1 className="text-lg font-bold text-orange-900">Conferma d&apos;ordine non disponibile</h1>
          <p className="text-sm text-orange-800">{message}</p>
          <Button variant="outline" className="gap-2 self-center" onClick={() => router.push(`/orders?open=${order.id}`)}>
            <ArrowLeft className="h-4 w-4" />
            Torna agli ordini
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="order-print-page min-h-dvh bg-background">
      <style jsx global>{`
        .order-print-page {
          background: #f0f2f5;
        }

        .metodo-sheet {
          width: 210mm;
          height: 297mm;
          box-sizing: border-box;
          margin: 0 auto;
          background: #fff;
          color: #000;
          font-family: Arial, Helvetica, sans-serif;
          font-size: 9.6pt;
          line-height: 1.12;
          padding: 9mm 6.8mm 6mm;
          overflow: hidden;
        }

        .sheet-viewport {
          margin: 0 auto;
        }

        .sheet-viewport .metodo-sheet {
          margin: 0;
          transform-origin: top left;
        }

        .company-header {
          display: grid;
          grid-template-columns: 86mm 1fr;
          column-gap: 5mm;
          min-height: 39mm;
        }

        .company-logo {
          display: block;
          width: 70mm;
          height: auto;
        }

        .company-legal {
          margin-top: 7mm;
          font-size: 7.3pt;
          line-height: 1.14;
        }

        .company-contacts {
          color: #008dcc;
        }

        .branches {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 3mm;
          font-size: 6.2pt;
          line-height: 1.11;
          padding-top: 0.4mm;
        }

        .branch-label {
          color: #008dcc;
          font-size: 5.6pt;
          font-weight: 700;
          margin-bottom: 0.8mm;
        }

        .branches p {
          overflow-wrap: normal;
        }

        .document-top {
          display: grid;
          grid-template-columns: 102mm 1fr;
          gap: 15mm;
          margin-top: 4mm;
          align-items: start;
        }

        .document-title {
          font-size: 12.5pt;
          font-weight: 800;
          margin: 0 0 0.8mm;
        }

        .meta-grid {
          border: 0.4mm solid #000;
          display: grid;
          grid-template-columns: 29mm 27mm 1fr;
        }

        .meta-cell {
          min-height: 7.2mm;
          border-right: 0.25mm solid #000;
          border-bottom: 0.25mm solid #000;
          padding: 0.45mm 1mm 0.65mm;
        }

        .meta-cell:nth-child(3n) {
          border-right: 0;
        }

        .meta-wide {
          grid-column: span 3;
        }

        .meta-two {
          grid-column: span 2;
        }

        .meta-label,
        .customer-label {
          display: block;
          font-size: 7.2pt;
          font-weight: 800;
          line-height: 1;
        }

        .meta-value {
          display: block;
          margin-top: 1.9mm;
          font-size: 9.8pt;
          font-weight: 800;
        }

        .meta-value-small {
          font-size: 8.7pt;
        }


        .customer-box {
          padding-top: 0.5mm;
          font-size: 9.6pt;
          font-weight: 800;
        }

        .customer-name {
          margin-top: 3mm;
          font-size: 11.2pt;
        }

        .customer-address {
          margin-top: 4.5mm;
          font-size: 10.5pt;
          line-height: 1.14;
        }

        .customer-vat {
          margin-top: 3.2mm;
          display: flex;
          gap: 7mm;
        }

        .customer-ref {
          margin-top: 4.5mm;
        }

        .page-number {
          margin-top: 5mm;
          text-align: right;
          font-size: 9.8pt;
          font-weight: 800;
        }

        .items-table {
          width: 100%;
          margin-top: 4mm;
          border-collapse: collapse;
          table-layout: fixed;
          font-size: 9.4pt;
        }

        .items-table th,
        .items-table td {
          border: 0.25mm solid #000;
          vertical-align: top;
        }

        .items-table th {
          height: 4.4mm;
          padding: 0.5mm 0.8mm;
          text-align: center;
          font-size: 8.8pt;
          font-weight: 800;
          white-space: nowrap;
        }

        .items-table td {
          padding: 0.9mm 1mm;
          overflow-wrap: break-word;
        }

        /* Corpo tabella "a colonne": nessun separatore orizzontale fra le righe, solo le linee verticali. */
        .items-table tbody td {
          border-top: 0;
          border-bottom: 0;
        }

        .items-table tbody tr:first-child td {
          padding-top: 1.6mm;
        }

        .code-col { width: 43mm; }
        .description-col { width: 68mm; }
        .um-col { width: 11mm; }
        .qty-col { width: 16mm; }
        .price-col { width: 18mm; }
        .discount-col { width: 14mm; }
        .amount-col { width: 18mm; }
        .vat-col { width: 8mm; }

        .code-cell {
          word-break: break-word;
          overflow-wrap: anywhere;
          padding-right: 1.6mm;
        }

        .discount-header {
          white-space: nowrap;
          font-size: 8.2pt;
        }

        .text-right {
          text-align: right;
        }

        .description-lines {
          white-space: pre-line;
          line-height: 1.22;
        }

        .filler-row td {
          height: var(--order-filler-height);
          padding: 0;
          border-top: 0;
        }

        /* Note del preventivo: restano nella sola colonna Descrizione, staccate dall'ultimo articolo. */
        .items-table tbody .notes-row td {
          padding-top: 3mm;
          line-height: 1.22;
        }

        /* Nota di riga: testo in corsivo nella sola colonna Descrizione, le altre colonne restano vuote. */
        .comment-row td {
          font-style: italic;
        }

        .notes-label {
          display: block;
          margin-bottom: 0.8mm;
          font-weight: 800;
        }

        .notes-content {
          margin: 0;
          white-space: pre-wrap;
        }

        .items-table tbody .totals-row td {
          border-top: 0.25mm solid #000;
          border-bottom: 0.25mm solid #000;
        }

        .totals-row td {
          height: 11mm;
          padding: 0.9mm 1.1mm;
          font-size: 8.8pt;
          font-weight: 800;
          vertical-align: middle;
        }

        /* Etichette su una riga, come quelle dell'intestazione: nelle celle da 26-32mm il corpo 8.8pt andava a capo. */
        .totals-label {
          display: block;
          margin-bottom: 2mm;
          font-size: 7.2pt;
          white-space: nowrap;
        }

        /* Importo mai spezzato (prima "39.271," / "95"); con totali enormi va a capo solo tra "EUR" e la cifra. */
        .totals-amount {
          white-space: nowrap;
        }

        @media print {
          @page {
            size: A4 portrait;
            margin: 0;
          }

          html,
          body {
            background: white !important;
          }

          .order-print-page {
            background: white !important;
          }

          .order-print-main {
            padding: 0 !important;
          }

          .sheet-frame {
            overflow: visible !important;
          }

          .sheet-viewport {
            width: auto !important;
            height: auto !important;
          }

          .metodo-sheet {
            transform: none !important;
          }

          .metodo-sheet {
            width: 210mm !important;
            height: 297mm !important;
            box-sizing: border-box !important;
            margin: 0 !important;
            box-shadow: none !important;
            page-break-after: avoid;
            page-break-inside: avoid;
          }
        }
      `}</style>

      <main className="order-print-main px-3 sm:px-4 py-5 md:py-8">
        <div className="no-print mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-lg font-bold">Conferma d&apos;ordine n. {order.id}</h1>
            <p className="text-sm text-muted-foreground">Layout A4 stile Metodo, pronto per il salvataggio in PDF.</p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Button variant="outline" onClick={() => router.push(`/orders?open=${order.id}`)} className="gap-2 w-full justify-center sm:w-auto">
              <ArrowLeft className="h-4 w-4" />
              Ordini
            </Button>
            <Button onClick={() => window.print()} className="gap-2 w-full justify-center sm:w-auto">
              <Printer className="h-4 w-4" />
              Esporta PDF
            </Button>
          </div>
        </div>

        <SheetPreview>
          <header className="company-header">
            <div>
              <Image
                src="/logo.svg"
                alt="IVICOLORS"
                width={257}
                height={52}
                className="company-logo"
                priority
              />
              <p className="company-legal">
                <strong>IVICOLORS S.R.L.</strong> Cap Soc. € 350.000,00 i.v. — REA n° 38503<br />
                CCIAA PN — Reg.Impr. PN/CF e P.IVA IT 00387760937 —<br />
                codice destinatario: W4KYJ8V<br />
                <span className="company-contacts">pec@pec.ivicolors.it — info@ivicolors.it — www.ivicolors.it</span>
              </p>
            </div>
            <div className="branches">
              <div>
                <p className="branch-label">Sede</p>
                <p><strong>33170 PORDENONE</strong><br />Viale Venezia, 69<br />0434.552886<br />0434.550254</p>
              </div>
              <div>
                <p className="branch-label">Filiali</p>
                <p><strong>33100 UDINE</strong><br />Via Civinina, 23<br />0432.480761<br />0432.851577</p>
              </div>
              <div>
                <p className="branch-label">&nbsp;</p>
                <p><strong>30025 FOSSALTA DI<br />PORTOGRUARO (VE)</strong><br />Via Manzoni, 15/A<br />0421.244079</p>
              </div>
              <div>
                <p className="branch-label">&nbsp;</p>
                <p><strong>34145 TRIESTE</strong><br />Piazzale dei Legnami, 1<br />040.828216</p>
              </div>
            </div>
          </header>

          <section className="document-top">
            <div>
              <h2 className="document-title">CONFERMA D&apos;ORDINE</h2>
              <div className="meta-grid">
                <div className="meta-cell">
                  <span className="meta-label">N.Ordine</span>
                  <span className="meta-value meta-value-small">{order.id}</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">Data Ordine</span>
                  <span className="meta-value meta-value-small">{formatDate(order.createdAt)}</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">Agente</span>
                  <span className="meta-value meta-value-small">{order.agenteFullName || order.agente || "*"}</span>
                </div>
                <div className="meta-cell meta-wide">
                  <span className="meta-label">Condizioni di Pagamento</span>
                  <span className="meta-value">Secondo accordi commerciali</span>
                </div>
                <div className="meta-cell meta-two">
                  <span className="meta-label">Banca d&apos;appoggio</span>
                  <span className="meta-value">&nbsp;</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">ABI/CAB</span>
                  <span className="meta-value">&nbsp;</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">Consegna prevista</span>
                  <span className="meta-value meta-value-small">{order.dataConsegna ? formatDate(order.dataConsegna) : "-"}</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">Telefono</span>
                  <span className="meta-value">&nbsp;</span>
                </div>
                <div className="meta-cell">
                  <span className="meta-label">Fax</span>
                  <span className="meta-value">&nbsp;</span>
                </div>
                <div className="meta-cell meta-wide">
                  <span className="meta-label">Destinazione diversa</span>
                  <span className="meta-value meta-value-small">{order.luogoConsegna?.trim() || "STESSA"}</span>
                </div>
              </div>
            </div>

            <div className="customer-box">
              <span className="customer-label">Spettabile</span>
              <p className="customer-name">{customer?.ragioneSociale || order.cliente}</p>
              {(customer?.indirizzo || customer?.capCitta) && (
                <p className="customer-address">
                  {customer?.indirizzo && <>{customer.indirizzo}<br /></>}
                  {customer?.capCitta}
                </p>
              )}
              {customer?.partitaIva && (
                <p className="customer-vat"><span>P.I.</span><span>{customer.partitaIva}</span></p>
              )}
              <p className="customer-ref">Alla C.A.</p>
              <p className="customer-ref">
                Ns. Rif.: <span>Ordine {order.id}{quotationNumero ? ` — Prev. ${quotationNumero}` : ""}</span>
              </p>
              {(order.cig || order.cup) && (
                <p className="customer-ref">
                  {order.cig && <span>CIG {order.cig}</span>}
                  {order.cig && order.cup && " — "}
                  {order.cup && <span>CUP {order.cup}</span>}
                </p>
              )}
              <p className="page-number">Pagina N. &nbsp;&nbsp;&nbsp;&nbsp; 1</p>
            </div>
          </section>

          <table className="items-table">
            <colgroup>
              <col className="code-col" />
              <col className="description-col" />
              <col className="um-col" />
              <col className="qty-col" />
              <col className="price-col" />
              <col className="discount-col" />
              <col className="amount-col" />
              <col className="vat-col" />
            </colgroup>
            <thead>
              <tr>
                <th>Codice Art.</th>
                <th>Descrizione</th>
                <th>U.M.</th>
                <th>Quantita&apos;</th>
                <th>Prezzo</th>
                <th className="discount-header">% Scon.</th>
                <th>Importo</th>
                <th>Iva</th>
              </tr>
            </thead>
            <tbody>
              {order.items.map((item, index) => {
                const rowKey = item.id ?? `${item.codice}-${index}`;
                if (getLineType(item) === "commento") {
                  return (
                    <tr key={rowKey} className="comment-row">
                      <td className="code-cell" />
                      <td className="description-lines">{item.descrizione}</td>
                      <td />
                      <td />
                      <td />
                      <td />
                      <td />
                      <td />
                    </tr>
                  );
                }
                return (
                  <tr key={rowKey}>
                    <td className="code-cell">{item.codice}</td>
                    <td className="description-lines">{item.descrizione}</td>
                    <td>{item.um}</td>
                    <td className="text-right">{item.qty % 1 === 0 ? item.qty : item.qty.toLocaleString("it-IT")}</td>
                    <td className="text-right">{formatUnitPrice(item.prezzoListino)}</td>
                    <td className="text-right">{displayDiscount(item)}</td>
                    <td className="text-right">{formatCurrency(getLineTotal(item))}</td>
                    <td className="text-right">22</td>
                  </tr>
                );
              })}
              {order.note.trim() && (
                <tr className="notes-row">
                  <td className="code-cell" />
                  <td className="description-lines">
                    <span className="notes-label">Note</span>
                    <p className="notes-content">{order.note.trim()}</p>
                  </td>
                  <td />
                  <td />
                  <td />
                  <td />
                  <td />
                  <td />
                </tr>
              )}
              <tr className="filler-row" aria-hidden="true" style={{ "--order-filler-height": `${fillerHeightMm}mm` } as CSSProperties}>
                <td />
                <td />
                <td />
                <td />
                <td />
                <td />
                <td />
                <td />
              </tr>
              <tr className="totals-row">
                <td colSpan={2} style={{ borderLeft: 0, borderBottom: 0 }} />
                <td colSpan={2}>
                  <span className="totals-label">Totale imponibile</span>
                  <span className="totals-amount">{formatCurrency(total)}</span>
                </td>
                <td colSpan={2}>
                  <span className="totals-label">Totale iva</span>
                  <span className="totals-amount">{formatCurrency(vatTotal)}</span>
                </td>
                <td colSpan={2}>
                  <span className="totals-label">Totale Documento</span>
                  EUR <span className="totals-amount">{formatCurrency(documentTotal)}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </SheetPreview>
      </main>
    </div>
  );
}