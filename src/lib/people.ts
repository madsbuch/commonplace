// ---------------------------------------------------------------------------
// People and institutions in the database: an item's authors and where they
// were, linking new names to existing records, merging, and what the library
// has from a person or a place. The decisions are in lib/peopleModel.ts.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { nowIso, store } from "./db";
import { newId } from "./ids";
import { groupOf, matchInstitution, matchPerson, resolver, type Named } from "./peopleModel";

export const PEOPLE_TABLES = ["people", "institutions", "authorships", "affiliations", "library_items"] as const;

const NamedSchema = z
  .object({ id: z.string(), name: z.string(), merged_into: z.string().nullable() })
  .transform((r): Named => ({ id: r.id, name: r.name, mergedInto: r.merged_into }));

export async function loadPeople(): Promise<Named[]> {
  return z.array(NamedSchema).parse(await store({ op: "people" }));
}

export async function loadInstitutions(): Promise<Named[]> {
  return z.array(NamedSchema).parse(await store({ op: "institutions" }));
}

/** An item's author, with the institutions they're listed with on it. */
export interface ItemAuthor {
  authorshipId: string;
  personId: string;
  name: string;
  institutions: { affiliationId: string; id: string; name: string }[];
}

const AuthorshipRowSchema = z.object({ id: z.string(), item_id: z.string(), person_id: z.string(), position: z.number() });
const AffiliationRowSchema = z.object({ id: z.string(), authorship_id: z.string(), institution_id: z.string() });

/** Authors of the given items, in their order, resolved through merges. */
async function authorsOf(itemIds: readonly string[]): Promise<Map<string, ItemAuthor[]>> {
  const out = new Map<string, ItemAuthor[]>();
  if (itemIds.length === 0) return out;
  const ships = z
    .array(AuthorshipRowSchema)
    .parse(await store({ op: "authorships_of", itemIds: [...itemIds] }));
  const affs = ships.length
    ? z
        .array(AffiliationRowSchema)
        .parse(await store({ op: "affiliations_of", authorshipIds: ships.map((s) => s.id) }))
    : [];
  const [people, insts] = await Promise.all([loadPeople(), loadInstitutions()]);
  const rp = resolver(people);
  const ri = resolver(insts);
  const personName = new Map(people.map((p) => [p.id, p.name]));
  const instName = new Map(insts.map((i) => [i.id, i.name]));
  for (const s of ships) {
    const pid = rp(s.person_id);
    const list = out.get(s.item_id) ?? [];
    list.push({
      authorshipId: s.id,
      personId: pid,
      name: personName.get(pid) ?? "Unknown",
      institutions: affs
        .filter((a) => a.authorship_id === s.id)
        .map((a) => {
          const iid = ri(a.institution_id);
          return { affiliationId: a.id, id: iid, name: instName.get(iid) ?? "Unknown" };
        }),
    });
    out.set(s.item_id, list);
  }
  return out;
}

// Spec: PPL-1
export async function itemAuthors(itemId: string): Promise<ItemAuthor[]> {
  return (await authorsOf([itemId])).get(itemId) ?? [];
}

/** Keeps `library_items.authors` (the line shown in lists and searched) in step with the authorships. */
async function refreshAuthorLine(itemId: string): Promise<void> {
  const line = (await itemAuthors(itemId)).map((a) => a.name).join(", ");
  await store({ op: "set_authors_line", id: itemId, line });
}

// Spec: PPL-2
/** The person `name` means: an existing one when exactly one matches, else a new one. */
async function personFor(name: string, known: Named[]): Promise<string> {
  const match = matchPerson(name, known);
  if (match) return resolver(known)(match);
  const id = newId("people");
  const at = nowIso();
  await store({ op: "add_person", id, name: name.trim(), at });
  known.push({ id, name: name.trim(), mergedInto: null });
  return id;
}

// Spec: PPL-2
async function institutionFor(name: string, known: Named[]): Promise<string> {
  const match = matchInstitution(name, known);
  if (match) return resolver(known)(match);
  const id = newId("institutions");
  const at = nowIso();
  await store({ op: "add_institution", id, name: name.trim(), at });
  known.push({ id, name: name.trim(), mergedInto: null });
  return id;
}

async function deleteAuthorships(itemId: string): Promise<void> {
  await store({ op: "remove_authorships", itemId });
}

// Spec: PPL-1, PPL-2
/** Replaces an item's authors and their institutions, linking names to existing people and institutions. */
export async function setItemAuthors(itemId: string, authors: readonly { name: string; institutions: readonly string[] }[]): Promise<void> {
  await deleteAuthorships(itemId);
  const people = await loadPeople();
  const insts = await loadInstitutions();
  const at = nowIso();
  let position = 0;
  for (const a of authors) {
    if (a.name.trim() === "") continue;
    const personId = await personFor(a.name, people);
    const shipId = newId("authorships");
    await store({ op: "add_authorship", id: shipId, itemId, personId, position: position++, at });
    const seen = new Set<string>();
    for (const name of a.institutions) {
      if (name.trim() === "") continue;
      const instId = await institutionFor(name, insts);
      if (seen.has(instId)) continue;
      seen.add(instId);
      await store({ op: "add_affiliation", id: newId("affiliations"), authorshipId: shipId, institutionId: instId });
    }
  }
  await refreshAuthorLine(itemId);
}

/** Removes an item's authorships with the item (the people and institutions stay). */
export async function removeItemAuthors(itemId: string): Promise<void> {
  await deleteAuthorships(itemId);
}

// Spec: PPL-7
/** Adds an author at the end of an item's list: an existing person by id, or a name. */
export async function addAuthor(itemId: string, who: { personId: string } | { name: string }): Promise<void> {
  const personId = "personId" in who ? who.personId : await personFor(who.name, await loadPeople());
  const last = z.number().nullable().parse(await store({ op: "last_position", itemId }));
  await store({ op: "add_authorship", id: newId("authorships"), itemId, personId, position: (last ?? -1) + 1, at: nowIso() });
  await refreshAuthorLine(itemId);
}

// Spec: PPL-7
export async function removeAuthorship(itemId: string, authorshipId: string): Promise<void> {
  await store({ op: "remove_authorship", id: authorshipId });
  await refreshAuthorLine(itemId);
}

// Spec: PPL-7
export async function addAffiliation(authorshipId: string, where: { institutionId: string } | { name: string }): Promise<void> {
  const institutionId = "institutionId" in where ? where.institutionId : await institutionFor(where.name, await loadInstitutions());
  await store({ op: "add_affiliation", id: newId("affiliations"), authorshipId, institutionId });
}

export async function removeAffiliation(affiliationId: string): Promise<void> {
  await store({ op: "remove_affiliation", id: affiliationId });
}

// Spec: PPL-6
export async function renamePerson(id: string, name: string): Promise<void> {
  if (name.trim() === "") return;
  await store({ op: "rename_person", id: resolver(await loadPeople())(id), name: name.trim(), at: nowIso() });
  for (const itemId of await itemsOfPeople(groupOf(await loadPeople(), id))) await refreshAuthorLine(itemId);
}

export async function renameInstitution(id: string, name: string): Promise<void> {
  if (name.trim() === "") return;
  await store({ op: "rename_institution", id: resolver(await loadInstitutions())(id), name: name.trim(), at: nowIso() });
}

// Spec: PPL-5
/** Marks `fromId` as the same person as `intoId`: from then on, they are one. */
export async function mergePeople(fromId: string, intoId: string): Promise<void> {
  const people = await loadPeople();
  const r = resolver(people);
  const from = r(fromId);
  const into = r(intoId);
  if (from === into) return;
  await store({ op: "merge_person", id: from, into, at: nowIso() });
  for (const itemId of await itemsOfPeople(groupOf(await loadPeople(), into))) await refreshAuthorLine(itemId);
}

// Spec: PPL-5
export async function mergeInstitutions(fromId: string, intoId: string): Promise<void> {
  const r = resolver(await loadInstitutions());
  const from = r(fromId);
  const into = r(intoId);
  if (from === into) return;
  await store({ op: "merge_institution", id: from, into, at: nowIso() });
}

async function itemsOfPeople(personIds: readonly string[]): Promise<string[]> {
  if (personIds.length === 0) return [];
  return z.array(z.string()).parse(await store({ op: "items_of_people", personIds: [...personIds] }));
}

/** A short line about an item, for lists. */
export interface ItemLine {
  id: string;
  title: string;
  year: number | null;
  kind: string;
}

const ItemLineSchema = z.object({ id: z.string(), title: z.string(), year: z.number().nullable(), kind: z.string() });

async function itemLines(ids: readonly string[]): Promise<ItemLine[]> {
  if (ids.length === 0) return [];
  return z.array(ItemLineSchema).parse(await store({ op: "item_lines", ids: [...ids] }));
}

/** Counts of items per person or institution, for the browse lists. */
export interface Counted {
  id: string;
  name: string;
  items: number;
}

// Spec: PPL-3
/** A person: their items, the institutions they were listed with, and who they wrote with. */
export async function personView(id: string): Promise<{ person: Named; items: ItemLine[]; institutions: Counted[]; coauthors: Counted[] } | null> {
  const people = await loadPeople();
  const r = resolver(people);
  const root = r(id);
  const person = people.find((p) => p.id === root);
  if (!person) return null;
  const group = groupOf(people, root);
  const itemIds = await itemsOfPeople(group);
  const authors = await authorsOf(itemIds);
  const insts = new Map<string, Counted>();
  const co = new Map<string, Counted>();
  for (const list of authors.values()) {
    for (const a of list) {
      if (a.personId === root) {
        for (const i of a.institutions) insts.set(i.id, { id: i.id, name: i.name, items: (insts.get(i.id)?.items ?? 0) + 1 });
      } else {
        co.set(a.personId, { id: a.personId, name: a.name, items: (co.get(a.personId)?.items ?? 0) + 1 });
      }
    }
  }
  const byCount = (a: Counted, b: Counted) => b.items - a.items || a.name.localeCompare(b.name);
  return { person, items: await itemLines(itemIds), institutions: [...insts.values()].sort(byCount), coauthors: [...co.values()].sort(byCount) };
}

// Spec: PPL-4
/** An institution: the items with an author listed there, and those authors. */
export async function institutionView(id: string): Promise<{ institution: Named; items: ItemLine[]; people: Counted[] } | null> {
  const insts = await loadInstitutions();
  const root = resolver(insts)(id);
  const institution = insts.find((i) => i.id === root);
  if (!institution) return null;
  const group = groupOf(insts, root);
  const itemIds = z.array(z.string()).parse(await store({ op: "items_of_institutions", institutionIds: group }));
  const authors = await authorsOf(itemIds);
  const ppl = new Map<string, Counted>();
  for (const list of authors.values()) {
    for (const a of list) {
      if (a.institutions.some((i) => i.id === root)) ppl.set(a.personId, { id: a.personId, name: a.name, items: (ppl.get(a.personId)?.items ?? 0) + 1 });
    }
  }
  return {
    institution,
    items: await itemLines(itemIds),
    people: [...ppl.values()].sort((a, b) => b.items - a.items || a.name.localeCompare(b.name)),
  };
}

/** Everyone with at least one item, and how many. */
export async function listPeople(): Promise<Counted[]> {
  const people = await loadPeople();
  const r = resolver(people);
  const rows = z.array(z.object({ person_id: z.string(), n: z.number() })).parse(
    await store({ op: "people_counts" }),
  );
  const name = new Map(people.map((p) => [p.id, p.name]));
  const out = new Map<string, Counted>();
  for (const row of rows) {
    const id = r(row.person_id);
    out.set(id, { id, name: name.get(id) ?? "Unknown", items: (out.get(id)?.items ?? 0) + row.n });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Every institution with at least one item, and how many. */
export async function listInstitutions(): Promise<Counted[]> {
  const insts = await loadInstitutions();
  const r = resolver(insts);
  const rows = z.array(z.object({ institution_id: z.string(), n: z.number() })).parse(
    await store({ op: "institution_counts" }),
  );
  const name = new Map(insts.map((i) => [i.id, i.name]));
  const out = new Map<string, Counted>();
  for (const row of rows) {
    const id = r(row.institution_id);
    out.set(id, { id, name: name.get(id) ?? "Unknown", items: (out.get(id)?.items ?? 0) + row.n });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}
