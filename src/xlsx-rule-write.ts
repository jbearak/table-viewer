/** The two worksheet representations of validation and conditional formatting.
 * Keep original XML spans until all formula groups and priorities are known. */
import { randomUUID } from 'node:crypto';
import { MAX_WORKBOOK_FILE_BYTES } from './spreadsheet-safety';
import {
    attribute_value_span, direct_child_elements, find_first_element_by_local_name,
    index_of_bytes, opening_tag_text, utf8_text, type QualifiedElementSpan, type Span,
} from './ooxml-worksheet-scan';
import { encode_xml_attr, get_attr, namespace_declarations, remove_attr } from './ooxml-xml';
import { apply_utf8_splices, encode_xml } from './xlsx-cell-write';
import { element_character_data, element_formula_text, NUMERIC_LITERAL } from './xlsx-structural-support';
import { parse_rule_sqref, rule_sqref_text, type RuleCellRange } from './formula-rule-split';
import { AreaIndex, intersection } from './xlsx-rule-index';
import { type RuleGroup, RuleMoves } from './xlsx-rule-move';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const STRICT = 'http://purl.oclc.org/ooxml/spreadsheetml/main';
const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
const XM = 'http://schemas.microsoft.com/office/excel/2006/main';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const AGGREGATES = new Set(['colorScale', 'dataBar', 'iconSet', 'duplicateValues', 'uniqueValues', 'top10', 'aboveAverage']);

interface Edit { start: number; end: number; text: string }
interface Slot extends Edit { attribute: boolean; nested?: boolean }

class Element {
    readonly span: Span;
    readonly open: string;
    readonly ns: string;
    readonly local: string;
    private readonly declarations: Map<string, string | null>;
    private children?: Element[];

    constructor(readonly xml: Uint8Array, entry: QualifiedElementSpan, readonly parent?: Element) {
        this.span = entry.element;
        this.open = opening_tag_text(xml, this.span);
        this.declarations = namespace_declarations(this.open);
        const colon = entry.name.indexOf(':');
        this.local = entry.name.slice(colon + 1);
        const prefix = colon < 0 ? '' : entry.name.slice(0, colon);
        this.ns = this.resolve(prefix) ?? (prefix ? '' : MAIN);
    }

    resolve(prefix: string): string | null | undefined {
        return this.declarations.has(prefix) ? this.declarations.get(prefix) : this.parent?.resolve(prefix);
    }

    all(): Element[] {
        return this.children ??= direct_child_elements(this.xml, this.span).map(child => new Element(this.xml, child, this));
    }

    named(local: string, ns = this.ns): Element[] {
        return this.all().filter(child => child.ns === ns && child.local === local);
    }

    attr(name: string): Slot | undefined {
        const text = get_attr(this.open, name);
        if (text === null) return;
        const span = attribute_value_span(this.xml, this.span.start, this.span.inner_start - 1, name)!;
        return { ...span, text, attribute: true };
    }

    text(): Slot {
        const text = element_formula_text(this.xml, this.span);
        return {
            start: this.span.inner_start, end: this.span.inner_end,
            text: text ?? element_character_data(this.xml, this.span), attribute: false, nested: text === undefined,
        };
    }
}

function edit(slot: Slot, text: string): Edit {
    return {
        start: slot.start, end: slot.end,
        text: slot.attribute ? encode_xml_attr(text).replace(/'/g, '&apos;') : encode_xml(text),
    };
}

function replace(node: Element, text: string): Edit {
    return { start: node.span.start, end: node.span.end, text };
}

function render(node: Element, changes: Edit[]): string {
    const { start, end } = node.span;
    if (!changes.length) return utf8_text(node.xml, start, end);
    return utf8_text(apply_utf8_splices(node.xml.subarray(start, end), changes.map(e => ({
        start: e.start - start, end: e.end - start, text: e.text,
    }))));
}

interface Rule {
    node: Element;
    slots: Slot[];
    groups: RuleGroup[];
    changed: boolean;
    priority?: Slot;
    ranks?: number[];
    id?: Slot;
    fallback?: Slot;
    pivot: boolean;
    location: string;
}

interface Section {
    node: Element;
    range: Slot;
    cells: RuleCellRange[];
    rules: Rule[];
    validation: boolean;
}

/** A Choice and its Fallback can reuse a priority. Independent
 * AlternateContent blocks, or a rule outside the choice, can coexist. */
function activeTogether(a: Rule, b: Rule): boolean {
    for (let branch = a.node.parent; branch; branch = branch.parent) {
        const alt = branch.parent;
        if (alt?.ns !== MC || alt.local !== 'AlternateContent') continue;
        for (let other = b.node.parent; other; other = other.parent) {
            if (other.parent === alt && other !== branch) return false;
        }
    }
    return true;
}

interface PrioritySlot {
    rank: number;
    pinned: boolean;
    copies: { rule: Rule; index: number }[];
    assigned: number;
    after: number;
    before: number;
    later: Set<PrioritySlot>;
}

function priorityIndex(slots: PrioritySlot[]) {
    return new AreaIndex(slots.flatMap(slot => slot.copies.flatMap(({ rule, index }) =>
        rule.groups[index].cells.map(box => ({ box, order: slot.rank, slot, rule })))));
}

/** Reserve the pivot ranks and keep ordinary copies in order. Only a
 * copy passing an overlapping pivot requires the more general allocator. */
function reservePivots(moves: RuleMoves, slots: PrioritySlot[], max: number): boolean {
    const pinned = slots.filter(slot => slot.pinned);
    const ranks = new Set(pinned.map(slot => slot.rank));
    const index = priorityIndex(pinned);
    let next = 1;
    for (const slot of slots) {
        if (slot.pinned) {
            slot.assigned = slot.rank;
            continue;
        }
        next = Math.max(next, slot.rank);
        while (ranks.has(next)) next++;
        if (next > max) return false;
        slot.assigned = next++;
        if (slot.assigned === slot.rank) continue;
        for (const { rule, index: n } of slot.copies) {
            for (const box of rule.groups[n].cells) {
                for (const hit of index.query(moves, b => !!intersection(b, box), slot.rank, () => slot.assigned)) {
                    if (activeTogether(rule, hit.rule)) return false;
                }
            }
        }
    }
    return true;
}

function fitAroundPivots(moves: RuleMoves, slots: PrioritySlot[]): void {
    const index = priorityIndex(slots);
    // Propagate the nearest constraining pivot along overlap chains.
    for (const slot of slots) {
        for (const { rule, index: n } of slot.copies) {
            for (const box of rule.groups[n].cells) {
                for (const hit of index.query(moves, b => !!intersection(b, box), slot.rank)) {
                    if (!activeTogether(rule, hit.rule)) continue;
                    hit.slot.after = Math.max(hit.slot.after, slot.pinned ? slot.rank : slot.after);
                    slot.later.add(hit.slot);
                }
            }
        }
    }
    for (let i = slots.length - 1; i >= 0; i--) {
        for (const next of slots[i].later) {
            slots[i].before = Math.min(slots[i].before, next.pinned ? next.rank : next.before);
        }
    }

    // Earlier overlapping copies have both an earlier (or equal) deadline
    // and an earlier (or equal) release. Stable deadline order therefore
    // preserves precedence when each takes the first available rank.
    const used = new Map<number, number>();
    const free = (rank: number) => {
        let next = rank;
        while (used.has(next)) next = used.get(next)!;
        while (rank < next) {
            const following = used.get(rank)!;
            used.set(rank, next);
            rank = following;
        }
        return next;
    };
    for (const slot of slots) {
        if (!slot.pinned) continue;
        slot.assigned = slot.rank;
        used.set(slot.rank, slot.rank + 1);
    }
    for (const slot of slots.filter(s => !s.pinned).sort((a, b) => a.before - b.before)) {
        slot.assigned = free(slot.after + 1);
        if (slot.assigned >= slot.before) moves.refuse('would change a PivotTable-linked priority');
        used.set(slot.assigned, slot.assigned + 1);
    }
}

/** A split keeps consecutive slots in precedence order. Mutually exclusive
 * alternatives may use the same slots. Leave existing gaps where possible. */
function priorities(moves: RuleMoves, rules: Rule[]): void {
    const split = rules.find(r => r.groups.length > 1);
    if (!split) return;
    moves.at(split.location);
    const max = 2_147_483_647;
    const byRank = new Map<number, PrioritySlot[]>();
    for (const rule of rules) {
        if (!rule.groups.length || (!rule.priority && rule.id)) continue;
        const rank = Number(rule.priority?.text);
        const run = byRank.get(rank) ?? [];
        moves.charge(1 + (run[0]?.copies.length ?? 0));
        if (!Number.isInteger(rank) || rank < 1 || rank > max
            || run[0]?.copies.some(other => activeTogether(rule, other.rule))) {
            moves.refuse('cannot split while conditional formatting priorities are ambiguous');
        }
        rule.ranks = [];
        for (let index = 0; index < rule.groups.length; index++) {
            const slot = run[index] ??= {
                rank, pinned: false, copies: [], assigned: 0, after: 0, before: max + 1, later: new Set(),
            };
            slot.pinned ||= rule.pivot;
            slot.copies.push({ rule, index });
        }
        byRank.set(rank, run);
    }
    const slots = [...byRank].sort(([a], [b]) => a - b).flatMap(([, run]) => run);
    if (slots.length > max) moves.refuse('would exceed Excel’s conditional formatting priority limit');
    // Reserve space before pinned ranks and Excel's upper limit, then
    // assign ordinary copies in one stable pass without any overlap checks.
    let ceiling = max;
    for (let i = slots.length - 1; i >= 0; i--) {
        const slot = slots[i];
        if (slot.pinned) ceiling = Math.min(ceiling, slot.rank);
        slot.assigned = Math.min(ceiling--, slot.rank);
    }
    let previous = 0;
    for (const slot of slots) {
        slot.assigned = Math.max(previous + 1, slot.assigned);
        if (slot.pinned && slot.assigned !== slot.rank) {
            if (!reservePivots(moves, slots, max)) fitAroundPivots(moves, slots);
            break;
        }
        previous = slot.assigned;
    }
    for (const slot of slots) {
        for (const { rule, index } of slot.copies) rule.ranks![index] = slot.assigned;
    }
}

function formulas(node: Element, validation: boolean): Slot[] {
    const slots: Slot[] = [];
    for (const child of node.all()) {
        if (validation && child.ns === node.ns && ['formula1', 'formula2'].includes(child.local)) {
            if (node.ns === X14) slots.push(...child.named('f', XM).map(f => f.text()));
            else slots.push(child.text());
        } else if (!validation && (node.ns === X14
            ? child.ns === XM && child.local === 'f'
            : child.ns === node.ns && child.local === 'formula')) {
            slots.push(child.text());
        } else if (!validation && child.ns === node.ns && ['colorScale', 'iconSet', 'dataBar'].includes(child.local)) {
            for (const value of child.named('cfvo')) {
                // Excel also accepts references in the Number, Percent
                // and Percentile boxes. Only the automatic bounds lack a value.
                if (/^(?:min|max|autoMin|autoMax)$/.test(get_attr(value.open, 'type') ?? '')) continue;
                const attr = value.attr('val');
                if (attr && !NUMERIC_LITERAL.test(attr.text.trim())) slots.push(attr);
                for (const f of value.named('f', XM)) {
                    const slot = f.text();
                    if (!NUMERIC_LITERAL.test(slot.text.trim())) slots.push(slot);
                }
            }
        } else if (child.ns === MC && child.local === 'AlternateContent') {
            // The x12ac:list choice is literal, including embedded commas.
            // Its formula1 fallback is normally a quoted string.
            for (const branch of child.all()) {
                for (const f of branch.all()) {
                    if (f.ns === node.ns && (validation ? /^formula[12]$/.test(f.local) : f.local === 'formula')) {
                        slots.push(f.text());
                    }
                }
            }
        }
    }
    return slots;
}

function plan(moves: RuleMoves, sheet: number, node: Element, validation: boolean): Section | undefined {
    const what = validation ? 'data validation' : 'conditional formatting';
    const refs = node.named('sqref', XM);
    const range = node.ns === X14 ? refs[0]?.text() : node.attr('sqref');
    const cells = range && parse_rule_sqref(range.text);
    const location = `the ${what} on "${moves.names[sheet]}" at ${range?.text.slice(0, 100) || '?'}`;
    moves.at(location);
    const children = validation ? [node] : node.named('cfRule');
    if (!cells || !range || range.nested || (node.ns === X14 && refs.length !== 1)) {
        if (moves.hasMoves(sheet) || children.some(c => formulas(c, validation).length)) {
            moves.refuse('has an unreadable range');
        }
        return;
    }
    const pivot = !validation && /^(1|true)$/i.test(get_attr(node.open, 'pivot') ?? '');
    const rules: Rule[] = [];
    for (const child of children) {
        const slots = formulas(child, validation);
        const texts = slots.map(slot => slot.text);
        const result = moves.move({ worksheet: sheet, cells, formulas: texts });
        const groups: RuleGroup[] = result ?? [{ cells, formulas: texts }];
        if (pivot && (groups.length !== 1 || groups[0].cells !== cells)) {
            moves.refuse('would move, remove or split a PivotTable-linked rule');
        }
        if (slots.some((slot, i) => slot.nested && groups.some(g => g.formulas[i] !== slot.text))) {
            moves.refuse('contains formula markup that cannot be rewritten');
        }
        if (groups.length > 1 && AGGREGATES.has(get_attr(child.open, 'type') ?? '')) {
            moves.refuse('would split one conditional formatting comparison into separate populations');
        }
        const links = child.named('extLst').flatMap(list => list.named('ext'))
            .flatMap(ext => ext.named('id', X14));
        if (result && links.length > 1) moves.refuse('has competing extension IDs');
        const priority = validation ? undefined : child.attr('priority');
        const id = !validation && child.ns === X14 ? child.attr('id') : undefined;
        if (result && !validation && child.ns === X14 && !priority && !id?.text) {
            moves.refuse('has an extension without an ID linking it to its conditional format');
        }
        rules.push({
            node: child, slots, groups, changed: result !== undefined, priority,
            pivot, id, fallback: links[0]?.text(), location,
        });
    }
    return { node, range, cells, rules, validation };
}

function checkLinks(moves: RuleMoves, rules: Rule[]): void {
    const ids = new Map<string, Rule[]>();
    for (const rule of rules) {
        // A ranked x14 rule is independent. Only an unranked data
        // bar extends a legacy rule through its ID.
        const id = rule.fallback ?? (!rule.priority && get_attr(rule.node.open, 'type') === 'dataBar'
            ? rule.id : undefined);
        if (id) {
            const key = id.text.toUpperCase();
            const list = ids.get(key) ?? [];
            list.push(rule);
            ids.set(key, list);
        }
    }
    for (const list of ids.values()) {
        const changed = list.find(r => r.changed);
        if (!changed) continue;
        moves.at(changed.location);
        if (list.length !== 2 || !list.some(r => r.fallback) || !list.some(r => r.id)
            || list[0].groups.length !== list[1].groups.length
            || list[0].groups.some((g, i) => !moves.sameCoverage(g.cells, list[1].groups[i].cells))) {
            moves.refuse('has missing or inconsistent conditional formatting extension records');
        }
    }
}

/** A copy gets its ID only after the entire replay. A split followed by a
 * return cut therefore leaves the original record and ID alone. */
function copies(section: Section, moves: RuleMoves, ids: Map<string, string>): string | undefined {
    const { node, range, cells, rules } = section;
    if (!rules.some(r => r.changed || (r.ranks && r.ranks[0] !== Number(r.priority?.text)))) return;
    const copies = new Map<string, { position: number; index: number }[]>();
    // A section may have many siblings, each kept in a different copy.
    // Drop entire runs of absent siblings in one splice, retaining comments
    // and any other XML between them from this shared string.
    let gaps = '';
    const offsets = [0];
    for (const [position, rule] of rules.entries()) {
        if (position) {
            gaps += utf8_text(node.xml, rules[position - 1].node.span.end, rule.node.span.start);
            offsets.push(gaps.length);
        }
        moves.at(rule.location);
        for (const [index, group] of rule.groups.entries()) {
            const key = group.cells === cells ? range.text : rule_sqref_text(group.cells);
            const members = copies.get(key) ?? [];
            members.push({ position, index });
            copies.set(key, members);
        }
    }
    const rangePosition = rules.findIndex(rule => rule.node.span.start > range.start);
    const out: string[] = [];
    // Deduct the original once. Each rendered copy contains only the
    // siblings kept in that copy, plus the surrounding section markup.
    let originalBytes = node.span.end - node.span.start;
    for (const [sqref, members] of copies) {
        moves.charge(members.length);
        const edits: Edit[] = [];
        if (sqref !== range.text) edits.push(edit(range, sqref));
        const omit = (from: number, to: number) => {
            if (from >= to) return;
            if (from < rangePosition && rangePosition < to) {
                // Keep a possible intervening xm:sqref available for its own edit.
                omit(from, rangePosition);
                omit(rangePosition, to);
                return;
            }
            edits.push({ start: rules[from].node.span.start, end: rules[to - 1].node.span.end,
                text: gaps.slice(offsets[from], offsets[to - 1]) });
        };
        let cursor = 0;
        for (const { position, index } of members) {
            omit(cursor, position);
            cursor = position + 1;
            const rule = rules[position];
            const group = rule.groups[index];
            rule.slots.forEach((slot, i) => {
                if (group.formulas[i] !== slot.text) edits.push(edit(slot, group.formulas[i]));
            });
            if (rule.priority && rule.ranks && rule.ranks[index] !== Number(rule.priority.text)) {
                edits.push(edit(rule.priority, String(rule.ranks[index])));
            }
            if (index === 0) continue;
            const id = rule.id ?? rule.fallback;
            if (id) {
                const key = `${id.text.toUpperCase()}:${index}`;
                const fresh = ids.get(key) ?? `{${randomUUID().toUpperCase()}}`;
                ids.set(key, fresh);
                edits.push(edit(id, fresh));
            }
            // Excel's revision UID identifies one validation, not its range.
            for (const match of rule.node.open.matchAll(/\s([\w.-]+):uid\s*=/g)) {
                if (rule.node.resolve(match[1]) !== 'http://schemas.microsoft.com/office/spreadsheetml/2014/revision') continue;
                const uid = rule.node.attr(`${match[1]}:uid`);
                if (uid) {
                    edits.push(edit(uid, `{${randomUUID().toUpperCase()}}`));
                    break;
                }
            }
        }
        omit(cursor, rules.length);
        const bytes = edits.reduce((n, e) => n + Buffer.byteLength(e.text) - (e.end - e.start),
            node.span.end - node.span.start);
        moves.reserve(Math.max(0, bytes - originalBytes));
        originalBytes = Math.max(0, originalBytes - bytes);
        out.push(render(node, edits));
    }
    return out.join('');
}

/** Only one Choice or Fallback contributes to the active validation
 * count. If the alternatives differ, omit the optional count attribute. */
function validationCounts(container: Element, members: Section[], removed: Set<Element>) {
    const sizes = new Map(members.map(s => [s.node, s.rules[0].groups.length]));
    function count(parent: Element): { min: number; max: number; empty: boolean } {
        let min = 0, max = 0, empty = true;
        for (const child of parent.all()) {
            const size = sizes.get(child);
            if (size !== undefined) {
                min += size;
                max += size;
                if (size) empty = false;
            } else if (child.ns === MC && child.local === 'AlternateContent') {
                const branches = child.all().map(count);
                if (!child.named('Fallback', MC).length) branches.push({ min: 0, max: 0, empty: true });
                min += Math.min(...branches.map(b => b.min));
                max += Math.max(...branches.map(b => b.max));
                if (branches.every(b => b.empty)) removed.add(child);
                else empty = false;
            } else empty = false; // Retain unrecognized children.
        }
        return { min, max, empty };
    }
    return count(container);
}

/** Called on the post-structure worksheet, before the cell writer. */
export function move_worksheet_rules(
    xml: Uint8Array, sheet: number, getMoves: () => RuleMoves,
): Uint8Array {
    if (index_of_bytes(xml, 'dataValidation') < 0 && index_of_bytes(xml, 'conditionalFormatting') < 0) return xml;
    const entry = find_first_element_by_local_name(xml, 'worksheet');
    if (!entry) throw new Error("Can't save this cut: could not read the worksheet containing validation or conditional formatting.");
    const root = new Element(xml, entry);
    if (root.ns !== MAIN && root.ns !== STRICT) return xml;

    const moves = getMoves();
    const sections: Section[] = [];
    const containers = new Map<Element, Section[]>();
    const add = (node: Element, validation: boolean, container?: Element) => {
        const section = plan(moves, sheet, node, validation);
        if (!section) return;
        sections.push(section);
        if (container) {
            const list = containers.get(container) ?? [];
            list.push(section);
            containers.set(container, list);
        }
    };
    const scan = (parent: Element, ns: string, depth: number, validations?: Element) => {
        if (depth > 16) throw new Error("Can't save this cut: too many nested compatibility branches around worksheet rules.");
        for (const child of parent.all()) {
            if (child.ns === MC && child.local === 'AlternateContent') {
                for (const branch of child.all()) scan(branch, ns, depth + 1, validations);
            } else if (child.ns === ns) {
                if (validations) {
                    if (child.local === 'dataValidation') add(child, true, validations);
                } else if (child.local === 'dataValidations') scan(child, ns, depth, child);
                else if (child.local === 'conditionalFormatting') add(child, false);
                else if (child.local === 'conditionalFormattings' && ns === X14) {
                    for (const cf of child.named('conditionalFormatting')) add(cf, false, child);
                } else if (child.local === 'extLst' && ns !== X14) {
                    for (const ext of child.named('ext')) scan(ext, X14, depth + 1);
                }
            }
        }
    };
    scan(root, root.ns, 0);
    const cf = sections.filter(s => !s.validation).flatMap(s => s.rules);
    checkLinks(moves, cf);
    priorities(moves, cf);
    const edits: Edit[] = [];
    const removed = new Set<Element>();
    for (const [container, members] of containers) {
        const validation = members[0].validation;
        const changed = members.find(s => s.rules.some(r => r.changed));
        if (!changed) continue;
        moves.at(changed.rules[0].location);
        if (!validation) {
            if (members.length === container.all().length && !members.some(s => s.rules.some(r => r.groups.length))) {
                removed.add(container);
            }
            continue;
        }
        const { min, max, empty } = validationCounts(container, members, removed);
        if (max > 65_534) moves.refuse('would exceed Excel’s limit of 65,534 validations');
        const slot = container.attr('count');
        if (empty) removed.add(container);
        else if (slot && min !== max) {
            edits.push({ start: container.span.start, end: container.span.inner_start, text: remove_attr(container.open, 'count') });
        } else if (slot && Number(slot.text) !== max) edits.push(edit(slot, String(max)));
    }
    const underRemoval = (node: Element) => {
        for (let parent = node.parent; parent; parent = parent.parent) if (removed.has(parent)) return true;
        return false;
    };
    const ids = new Map<string, string>();
    for (const section of sections) {
        if (underRemoval(section.node)) continue;
        const text = copies(section, moves, ids);
        if (text !== undefined) edits.push(replace(section.node, text));
    }
    // An empty extension may have siblings. Remove its wrapper only once all
    // children are gone, never dropping an unrelated extension.
    for (const node of removed) {
        const parent = node.parent;
        if (parent && ['ext', 'extLst'].includes(parent.local) && !removed.has(parent) && parent.all().every(c => removed.has(c))) {
            removed.add(parent);
        }
    }
    for (const node of removed) {
        if (!underRemoval(node)) edits.push(replace(node, ''));
    }
    if (edits.length) {
        const size = edits.reduce((n, e) => n + Buffer.byteLength(e.text) - (e.end - e.start), xml.length);
        if (size > MAX_WORKBOOK_FILE_BYTES) moves.refuse('would exceed the worksheet size limit');
    }
    return apply_utf8_splices(xml, edits);
}
