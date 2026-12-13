import { parse_relationships, resolve_internal_target } from './ooxml-relationships';
import { direct_child_elements, find_first_element_by_local_name, get_tag_attr, xml_character_data, type Span } from './ooxml-worksheet-scan';
import { a1_formula_reference_at, is_cached_error } from './xlsx-formula';
import { collect_formula_output, stored_spill_formula, spill_origin, type FormulaCacheDependencies } from './xlsx-formula-cache';
import type { ZipPackage } from './zip-package';

export interface GroupContext {
    autoNoTable: boolean;
    dynamic(cm: string): boolean;
}

/** Resolve the metadata relationship once. Unknown or broken records cannot
 * prove a single-cell result is a legacy CSE formula. */
export function group_context(zip: ZipPackage, workbook: Uint8Array): GroupContext {
    const calc = find_first_element_by_local_name(workbook, 'calcPr')?.element;
    const autoNoTable = !!calc && get_tag_attr(workbook, calc.start, calc.inner_start, 'calcMode') === 'autoNoTable';
    let records: boolean[] | undefined;
    return { autoNoTable, dynamic(cm) {
        if (!records) {
            try { records = dynamic_records(zip); } catch { records = []; }
        }
        return records[Number(cm) - 1] ?? true;
    } };
}

function dynamic_records(zip: ZipPackage): boolean[] {
    if (!zip.canReadOptionalParts) return [];
    const rels = parse_relationships(zip.read_text('/xl/_rels/workbook.xml.rels') ?? '');
    const rel = [...rels.values()].find(r => !r.external && r.type.toLowerCase().endsWith('/sheetmetadata'));
    if (!rel) return [];
    const target = resolve_internal_target('xl/workbook.xml', rel.target);
    if (!target) return [];
    const xml = zip.read('/' + target);
    if (!xml) return [];
    const root = find_first_element_by_local_name(xml, 'metadata')?.element;
    if (!root) return [];
    const children = (span: Span, local: string) => direct_child_elements(xml, span)
        .filter(child => child.name.split(':').at(-1) === local).map(child => child.element);
    const attr = (span: Span, name: string) => get_tag_attr(xml, span.start, span.inner_start, name);
    const types = children(root, 'metadataTypes').flatMap(s => children(s, 'metadataType').map(t => attr(t, 'name')));
    const future = children(root, 'futureMetadata').filter(s => attr(s, 'name') === 'XLDAPR')
        .flatMap(s => children(s, 'bk').map(bk => {
            const props = find_first_element_by_local_name(xml.subarray(bk.inner_start, bk.inner_end), 'dynamicArrayProperties');
            if (!props) return true;
            const p = props.element;
            const flag = get_tag_attr(xml, bk.inner_start + p.start, bk.inner_start + p.inner_start, 'fDynamic');
            return flag !== '0' && flag !== 'false';
        }));
    // cm and t are one-based. v indexes the futureMetadata blocks from zero.
    return children(root, 'cellMetadata').flatMap(s => children(s, 'bk').map(bk => {
        const records = children(bk, 'rc');
        return !records.length || records.some(rc => {
            const type = types[Number(attr(rc, 't')) - 1];
            const v = attr(rc, 'v') ?? '';
            return !type || (type === 'XLDAPR' && (!/^\d+$/.test(v) || (future[Number(v)] ?? true)));
        });
    }));
}

/** An empty string is a result. A missing or malformed array cache
 * cannot establish ownership of the advertised extent. */
export function group_cache_value(
    xml: Uint8Array, value: Span | undefined, type: string | null, array: boolean,
): string | undefined {
    if (!value) return undefined;
    if (!array && type !== 'e') return 'cached';
    const text = xml_character_data(xml, value.inner_start, value.inner_end);
    if (array && direct_child_elements(xml, value, 0).length) return undefined;
    if (type === 'e' || type === 'str') return text;
    if (!text.trim()) return undefined;
    if (type === 'b') return /^(0|1|true|false)$/.test(text) ? text : undefined;
    if (type === 's') return /^\d+$/.test(text) ? text : undefined;
    if (type === 'd') return Number.isFinite(Date.parse(text)) ? text : undefined;
    if (type !== null && type !== 'n') return undefined;
    return /^[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+\-]?\d+)?$/.test(text.trim())
        && Number.isFinite(Number(text)) ? text : undefined;
}

/** #SPILL! describes a blocked extent. Other Excel errors can be the
 * first element of a successful array, with or without cell metadata. */
export function owns_cached_followers(
    kind: string | null, cm: string | null, cellType: string | null, value: string | undefined,
): boolean {
    if (cellType === 'e' && value === '#SPILL!') return false;
    if (kind !== 'array' && cm === null) return true;
    return value !== undefined && (cellType !== 'e' || is_cached_error(value));
}

export function collect_group(
    cache: FormulaCacheDependencies, sheet: number, row: number, column: number,
    type: string | null, ref: string | null, text: string, cm: string | null,
    cellType: string | null, value: string | undefined,
    attr: (name: string) => string | null, context?: GroupContext,
): void {
    const blocked = cellType === 'e' && value === '#SPILL!';
    // Excel stores a formula returning "" with an empty <v>. Only an
    // absent element leaves the shape of a plain formula unknown.
    const missing = value === undefined;
    const dynamic = blocked || (cm !== null && (context?.dynamic(cm) ?? true))
        || (missing && (type === 'array' || (type !== 'dataTable' && stored_spill_formula(text))));
    if (dynamic) {
        (cache.dynamic ??= []).push(spill_origin(row, column));
        // Clearing a blocker can change the result without touching any
        // named precedent. The attempted spill extent may be absent.
        if (blocked || missing) cache.onEdit.push(row, column);
    }
    if (type !== 'array' && type !== 'dataTable') return;
    if (blocked) return;
    const before = cache.outputs.length;
    collect_formula_output(cache, type, ref, row, column);
    if (cache.outputs.length === before) {
        if (type === 'dataTable') cache.onEdit.push(row, column);
        return;
    }
    // Keep the potential output for calculator read guards. Only a
    // verified extent can hide a stored value in the live grid.
    if (!owns_cached_followers(type, cm, cellType, value)) {
        cache.outputs[before] = { ...cache.outputs[before], unowned: true };
    }
    if (type !== 'dataTable') return;
    const box = cache.outputs[before];
    const flag = (key: string) => {
        const value = attr(key);
        if (value === null || value === '0' || value === 'false') return false;
        if (value === '1' || value === 'true') return true;
        return undefined;
    };
    const two = flag('dt2D'), across = flag('dtr');
    const input = (key: string) => {
        const name = attr(key);
        const ref = name && a1_formula_reference_at(name, 0);
        return ref && ref.length === name!.length && ref.reference.firstRow === ref.reference.lastRow
            && ref.reference.firstColumn === ref.reference.lastColumn && !ref.reference.sheetName;
    };
    if (!row || !column || !input('r1') || (two && !input('r2')) || (!two && attr('r2') !== null)
        || two === undefined || across === undefined || (two && across) || flag('del1') !== false || flag('del2') !== false
        || context?.autoNoTable || !context) cache.onEdit.push(row, column);
    if (!row || !column) return;
    // dtr exchanges the roles of the two strips. Both are inputs either
    // way. A two-variable table also reads the model in the corner.
    (cache.groupInputs ??= []).push(
        row, column, sheet, row - 1, two ? column - 1 : column, row - 1, box.lastColumn,
        row, column, sheet, row, column - 1, box.lastRow, column - 1,
    );
}
