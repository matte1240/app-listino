import { NextRequest, NextResponse } from "next/server";
import { verifyToken, COOKIE_NAME } from "@/lib/auth";
import { getDb } from "@/lib/db";
import type { Anagrafica } from "@/types";

interface DbAnagraficaRow {
  id: number;
  codice: string;
  ragione_sociale: string;
  indirizzo: string;
  cap_citta: string;
  piva: string;
}

function dbToAnagrafica(row: DbAnagraficaRow): Anagrafica {
  return {
    id: row.id,
    codice: row.codice,
    ragioneSociale: row.ragione_sociale,
    indirizzo: row.indirizzo,
    capCitta: row.cap_citta,
    partitaIva: row.piva,
  };
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function GET(req: NextRequest) {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  if (!token) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });
  const payload = await verifyToken(token);
  if (!payload) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  const limitRaw = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "30", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 30;

  const db = getDb();

  let rows: DbAnagraficaRow[] = [];

  if (!q) {
    rows = db
      .prepare(
        `SELECT id, codice, ragione_sociale, indirizzo, cap_citta, piva
         FROM anagrafiche
         ORDER BY ragione_sociale ASC
         LIMIT ?`
      )
      .all(limit) as DbAnagraficaRow[];
  } else {
    const normalizedQ = normalizeSearch(q);
    const containsNormalized = `%${normalizedQ}%`;
    const contains = `%${q}%`;
    const exact = q;
    const prefix = `${q}%`;

    rows = db
      .prepare(
        `SELECT id, codice, ragione_sociale, indirizzo, cap_citta, piva
         FROM anagrafiche
         WHERE search_text LIKE ?
            OR ragione_sociale LIKE ?
            OR codice LIKE ?
            OR piva LIKE ?
         ORDER BY
            CASE
              WHEN ragione_sociale = ? THEN 0
              WHEN ragione_sociale LIKE ? THEN 1
              WHEN codice = ? THEN 2
              ELSE 3
            END,
            ragione_sociale ASC
         LIMIT ?`
      )
      .all(
        containsNormalized,
        contains,
        contains,
        contains,
        exact,
        prefix,
        exact,
        limit
      ) as DbAnagraficaRow[];
  }

  return NextResponse.json({ anagrafiche: rows.map(dbToAnagrafica) });
}

function normalizeIdentifier(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "").trim();
}

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** POST /api/anagrafiche — inserimento manuale di un cliente (solo admin). */
export async function POST(req: NextRequest) {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  if (!token) return NextResponse.json({ error: "Non autorizzato" }, { status: 401 });
  const payload = await verifyToken(token);
  if (!payload || payload.role !== "admin") {
    return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });

  const ragioneSociale = cleanText(body.ragioneSociale, 200);
  const indirizzo = cleanText(body.indirizzo, 200);
  const capCitta = cleanText(body.capCitta, 120);
  const partitaIva = cleanText(body.partitaIva, 32);
  let codice = cleanText(body.codice, 40);

  if (!ragioneSociale) {
    return NextResponse.json({ error: "La ragione sociale è obbligatoria" }, { status: 400 });
  }

  const db = getDb();

  if (codice) {
    const key = normalizeIdentifier(codice);
    const clash = (db.prepare("SELECT codice FROM anagrafiche").all() as { codice: string }[]).some(
      (row) => normalizeIdentifier(row.codice) === key
    );
    if (clash) {
      return NextResponse.json({ error: `Esiste già un cliente con codice ${codice}` }, { status: 409 });
    }
  }

  const pivaNorm = normalizeIdentifier(partitaIva);
  if (pivaNorm) {
    const dup = db
      .prepare("SELECT ragione_sociale FROM anagrafiche WHERE piva_norm = ? LIMIT 1")
      .get(pivaNorm) as { ragione_sociale: string } | undefined;
    if (dup) {
      return NextResponse.json(
        { error: `La partita IVA è già presente in anagrafica (${dup.ragione_sociale})` },
        { status: 409 }
      );
    }
  }

  const insert = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO anagrafiche (codice, ragione_sociale, indirizzo, cap_citta, piva, piva_norm, search_text, rap, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, datetime('now'))`
      )
      .run(codice, ragioneSociale, indirizzo, capCitta, partitaIva, pivaNorm, "");
    const id = Number(result.lastInsertRowid);
    // Senza codice si assegna MAN-<id>: resta univoco e non collide con gli import Excel.
    if (!codice) codice = `MAN-${String(id).padStart(6, "0")}`;
    const searchText = normalizeSearch([codice, ragioneSociale, indirizzo, capCitta, partitaIva].join(" "));
    db.prepare("UPDATE anagrafiche SET codice = ?, search_text = ? WHERE id = ?").run(codice, searchText, id);
    return id;
  });

  const id = insert();
  const row = db
    .prepare("SELECT id, codice, ragione_sociale, indirizzo, cap_citta, piva FROM anagrafiche WHERE id = ?")
    .get(id) as DbAnagraficaRow;
  return NextResponse.json({ anagrafica: dbToAnagrafica(row) }, { status: 201 });
}
