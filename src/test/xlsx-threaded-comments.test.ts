import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { XlsxCellEdit } from '../xlsx-cell-write';
import { write_xlsx_workbook_cell_edits } from '../xlsx-package';
import { ZipPackage } from '../zip-package';

const COMMENTS = '/xl/comments1.xml';
const THREADS = '/xl/threadedComments/threadedComment1.xml';
const PERSONS = '/xl/persons/person.xml';
const VML = '/xl/drawings/vmlDrawing1.vml';
const RELS = '/xl/worksheets/_rels/sheet1.xml.rels';
const SHEET = '/xl/worksheets/sheet1.xml';
const WORKBOOK_RELS = '/xl/_rels/workbook.xml.rels';
const TYPES = '/[Content_Types].xml';
const NS = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
const MS = 'http://schemas.microsoft.com/office/2017/10/relationships';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const guid = (i: number) => `{ABCDEF00-0000-0000-0000-${String(i).padStart(12, '0')}}`;
const root = guid(1);
const other = guid(2);
const person = guid(3);
const text = (zip: ZipPackage, path: string) => Buffer.from(zip.read(path)!).toString();
function patch(zip: ZipPackage, path: string, from: string | RegExp, to: string) {
    const before = text(zip, path);
    expect(before).toMatch(from);
    zip.replace(path, Buffer.from(before.replace(from, to)));
}
const link = (type: string, target: string, id = 'rId99') =>
    `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`;
const message = (id: string, ref: string, parent?: string) =>
    `<tc:threadedComment personId="${person}" id="${id}"`
    + (parent ? ` parentId="${parent}"` : ' done="1"')
    + ` dT="2026-01-01T00:00:00Z" ref='${ref}'><tc:text>Voilà 😃</tc:text></tc:threadedComment>`;
const records = (body: string) => `<tc:ThreadedComments xmlns:tc="${NS}">${body}</tc:ThreadedComments>`;
function add_threads(zip: ZipPackage, number: number, body: string) {
    const path = `/xl/threadedComments/threadedComment${number}.xml`;
    zip.add(path, Buffer.from(records(body)));
    patch(zip, RELS, '</Relationships>', link(`${MS}/threadedComment`, path, `rIdT${number}`) + '</Relationships>');
    patch(zip, TYPES, '</Types>',
        `<Override PartName="${path}" ContentType="application/vnd.ms-excel.threadedcomments+xml"/></Types>`);
    return path;
}

// openpyxl, XlsxWriter, rust_xlsxwriter and xlkit don't emit threads or persons.
// Start from XlsxWriter's real notes and VML and add those parts per MS-XLSX 2.1.17–18.
function fixture() {
    const zip = ZipPackage.open(readFileSync('src/test/fixtures/notes.xlsx'));
    zip.add(PERSONS, Buffer.from(`<personList xmlns="${NS}"><person id="${person}" displayName="Mía"/></personList>`));
    patch(zip, WORKBOOK_RELS, '</Relationships>', link(`${MS}/person`, 'persons/person.xml') + '</Relationships>');
    patch(zip, TYPES, '</Types>',
        `<Override PartName="${PERSONS}" ContentType="application/vnd.ms-excel.person+xml"/></Types>`);
    patch(zip, COMMENTS, '</authors>', `<author>tc=${root}</author><author>tc=${other}</author></authors>`);
    for (const [cell, index] of [['B2', 1], ['G7', 2]] as const) {
        patch(zip, COMMENTS, `ref="${cell}" authorId="0"`, `ref="${cell}" authorId="${index}"`);
    }
    patch(zip, COMMENTS, 'note on B2', '[Threaded comment]\n\nComment: Voilà');
    add_threads(zip, 1, message(guid(4), 'B2', root.toLowerCase()) + message(other, 'G7')
        + message(root, 'B2') + message(guid(5), 'B2', root));
    return zip;
}

type Cell = [number, number];
const b2: Cell = [1, 1];
const c10: Cell = [9, 2];
const g7: Cell = [6, 6];
const a1: Cell = [0, 0];
const cut = (from: Cell = b2, to: Cell = c10): XlsxCellEdit[] => [
    { row: from[0], col: from[1], value: '' },
    { row: to[0], col: to[1], value: 'hello', movedFrom: { row: from[0], col: from[1] } },
];
const save = (zip: ZipPackage, edits = cut()) =>
    ZipPackage.open(write_xlsx_workbook_cell_edits(zip.write(), [{ sheetIndex: 0, edits }]));
const no_boxes = (zip: ZipPackage) => patch(zip, VML, /<v:shape [^>]*type="#_x0000_t202"[\s\S]*?<\/v:shape>/g, '');
function other_sheet(zip: ZipPackage, links: string) {
    zip.add('/xl/worksheets/_rels/sheet2.xml.rels', Buffer.from(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links}</Relationships>`));
}
function another_placeholder(zip: ZipPackage) {
    other_sheet(zip, link('http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments', '../comments2.xml'));
    zip.add('/xl/comments2.xml', Buffer.from(`<comments xmlns="${MAIN}"><authors><author>tc=${root}</author></authors>`
        + '<commentList><comment ref="E9" authorId="0"><text><t>Copy</t></text></comment></commentList></comments>'));
}
const copy_to_d5 = (zip: ZipPackage) => patch(zip, COMMENTS, 'ref="D5" authorId="0"', 'ref="D5" authorId="1"');

describe('cut cells with threaded comments', () => {
    it('moves a root and both replies with their placeholder and shape, preserving everything else', () => {
        const zip = fixture();
        patch(zip, THREADS, '<tc:ThreadedComments', '\uFEFF<tc:ThreadedComments');
        patch(zip, THREADS, '</tc:text>', '</tc:text><tc:mentions/><tc:extLst/>');
        const saved = save(zip);
        expect(text(saved, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
        expect(text(saved, COMMENTS)).toBe(text(zip, COMMENTS).replace('ref="B2"', 'ref="C10"'));
        expect(text(saved, VML)).toBe(text(zip, VML)
            .replace('margin-left:107.25pt;margin-top:7.5pt', 'margin-left:155.25pt;margin-top:152.25pt')
            .replace('2, 15, 0, 10, 4, 15, 4, 4', '3, 15, 8, 10, 5, 60, 12, 4')
            .replace('<x:Row>1</x:Row><x:Column>1</x:Column>', '<x:Row>9</x:Row><x:Column>2</x:Column>'));
        for (const name of zip.part_names()) {
            if (![THREADS, COMMENTS, VML, SHEET, '/xl/sharedStrings.xml'].includes('/' + name.replace(/^\//, ''))) {
                expect(saved.read(name), name).toEqual(zip.read(name));
            }
        }
        const again = save(saved, cut(c10, [4, 2]));
        expect(text(again, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C5'"));
    });

    it('follows the author marker across stale refs, XML escapes and a different uid', () => {
        const zip = fixture();
        patch(zip, COMMENTS, `tc=${root}`, `Mía <![CDATA[t]]><!--ignored-->_x0063_&#61;${root.toLowerCase()}!`);
        patch(zip, COMMENTS, 'ref="B2" authorId="1"', `xmlns:xr="urn:revision" xr:uid="${other}" ref="$b$2" authorId=" +01 "`);
        patch(zip, COMMENTS, '[Threaded comment]', 'Commentaire');
        patch(zip, THREADS, /ref='B2'/g, "ref='H20'");
        patch(zip, THREADS, "ref='H20'", "ref='A1'");
        const saved = save(zip);
        expect(text(saved, THREADS)).toBe(text(zip, THREADS).replace(/ref='(H20|A1)'/g, "ref='C10'"));
        expect(text(saved, COMMENTS)).toBe(text(zip, COMMENTS).replace('$b$2', 'C10'));
        expect(text(save(zip, cut(a1, [19, 7])), THREADS)).toBe(text(zip, THREADS));
        expect(text(save(zip, cut([19, 7])), THREADS)).toBe(text(zip, THREADS));
    });

    it('allows a plain note to land on the stale cell of a reply', () => {
        const zip = fixture();
        patch(zip, THREADS, "ref='B2'", "ref='C10'");
        const saved = save(zip, cut(a1));
        expect(text(saved, THREADS)).toBe(text(zip, THREADS));
        expect(text(saved, COMMENTS)).toBe(text(zip, COMMENTS).replace('ref="A1"', 'ref="C10"'));
    });

    it('moves a blank cell with a thread while leaving a second threaded part untouched', () => {
        const zip = fixture();
        patch(zip, THREADS, message(other, 'G7'), '');
        const second = add_threads(zip, 2, message(other, 'G7'));
        const saved = save(zip, cut(g7));
        expect(text(saved, second)).toBe(records(message(other, 'C10')));
        expect(text(saved, THREADS)).toBe(text(zip, THREADS));
    });

    it('moves without a drawing or with a drawing holding only a button', () => {
        const zip = fixture();
        no_boxes(zip);
        expect(text(zip, VML)).not.toContain('ObjectType="Note"');
        expect(text(zip, VML)).toContain('ObjectType="Button"');
        const saved = save(zip);
        expect(text(saved, VML)).toBe(text(zip, VML));
        expect(text(saved, THREADS)).toContain("ref='C10'");
        patch(zip, SHEET, /<legacyDrawing [^>]*\/>/, '');
        patch(zip, RELS, /<Relationship Id="rId1" [^>]*\/>/, '');
        zip.remove(VML);
        expect(text(save(zip), THREADS)).toBe(text(saved, THREADS));
    });

    it('keeps a secondary copy independent even when moved before the first cell address', () => {
        const zip = fixture();
        copy_to_d5(zip);
        const secondary = save(zip, cut([4, 3], [0, 1]));
        expect(text(secondary, COMMENTS)).toBe(text(zip, COMMENTS).replace('ref="D5"', 'ref="B1"'));
        expect(text(secondary, VML)).toContain('<x:Row>0</x:Row><x:Column>1</x:Column>');
        expect(text(secondary, THREADS)).toBe(text(zip, THREADS));
        const both = save(zip, [...cut(), ...cut([4, 3], [0, 1])]);
        expect(text(both, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
        another_placeholder(zip);
        expect(() => save(zip)).toThrow(/matching placeholders on multiple worksheets/);
        expect(text(save(zip, cut([4, 3], [0, 1])), THREADS)).toBe(text(zip, THREADS));
    });

    it('swaps a thread and a note in one gesture and checks each intermediate landing', () => {
        const zip = fixture();
        const swap = save(zip, [cut(b2, a1)[1], cut(a1, b2)[1]]);
        expect(text(swap, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='A1'"));
        expect(text(swap, COMMENTS)).toContain('ref="B2" authorId="0"');
        for (const [from, to] of [[b2, a1], [a1, b2], [b2, g7]]) {
            expect(() => save(zip, cut(from, to))).toThrow(/would land on/);
        }
        expect(() => save(zip, [cut()[0], cut(a1)[0], { row: 9, col: 2, value: 'x', movedFrom: { row: 0, col: 0, order: 2, previous: [
            { sourceRow: 1, sourceCol: 1, destinationRow: 0, destinationCol: 0, order: 1 },
        ] } }])).toThrow(/would land on A1/);
        expect(text(save(zip, cut([2, 2], b2)), THREADS)).toBe(text(zip, THREADS));
    });

    it('preserves a clamped round trip but replays earlier gestures when a thread ends away', () => {
        const zip = fixture();
        const chain = (row: number): XlsxCellEdit[] => [
            { row: 6, col: 6, value: '' },
            { row: 0, col: 6, value: '' },
            { row, col: 6, value: 'x', valueEditOrder: 2, movedFrom: { row: 0, col: 6, order: 2, previous: [
                { sourceRow: 6, sourceCol: 6, destinationRow: 0, destinationCol: 6, order: 1 },
            ] } },
        ];
        const separate = save(save(zip, cut(g7, [0, 6])), cut([0, 6], [2, 6]));
        const combined = save(zip, chain(2));
        const back = save(zip, chain(6));
        const self = save(zip, [cut(b2, b2)[1]]);
        const mixed = save(zip, [...chain(6), ...cut()]);
        const single = save(zip);
        for (const name of [COMMENTS, THREADS, VML]) {
            expect(text(combined, name)).toBe(text(separate, name));
            expect(text(back, name)).toBe(text(zip, name));
            expect(text(self, name)).toBe(text(zip, name));
            expect(text(mixed, name)).toBe(text(single, name));
        }
    });

    it('clamps margins per gesture with and without an anchor', () => {
        for (const [file, path] of [['notes-openpyxl.xlsx', '/xl/drawings/commentsDrawing1.vml'], ['notes.xlsx', VML]]) {
            const zip = ZipPackage.open(readFileSync('src/test/fixtures/' + file));
            if (path === VML) {
                // Offset the anchor from the top edge so the first hop shifts
                // it by a whole row but clamps the independently stored margin.
                patch(zip, VML, 'margin-top:7.5pt', 'margin-top:1.5pt');
                patch(zip, VML, '2, 15, 0, 10, 4, 15, 4, 4', '2, 15, 1, 10, 4, 15, 5, 4');
            }
            const combined = save(zip, [
                cut()[0],
                { row: 0, col: 1, value: '', valueEditOrder: 2, movedFrom: { row: 1, col: 1, order: 1 } },
                { row: 2, col: 1, value: 'hello', valueEditOrder: 2, movedFrom: { row: 0, col: 1, order: 2 } },
            ]);
            const separate = save(save(zip, cut(b2, [0, 1])), cut([0, 1], [2, 1]));
            expect(text(combined, path)).toBe(text(separate, path));
            expect(text(combined, path)).toContain('margin-top:30pt');
        }
    });

    it('explains an orphan and a plain-author fallback without blocking an unrelated move', () => {
        // Reproduce the SheetJS #2779 layout by hand. The tc= author is unused.
        const zip = fixture();
        patch(zip, COMMENTS, '<author></author>', '<author>Maria</author>');
        patch(zip, COMMENTS, 'ref="B2" authorId="1"', 'ref="A2" authorId="0"');
        patch(zip, THREADS, /ref='B2'/g, "ref='A2'");
        patch(zip, VML, '<x:Row>1</x:Row><x:Column>1', '<x:Row>1</x:Row><x:Column>0');
        expect(() => save(zip, cut([1, 0]))).toThrow(/A2 has no matching tc= placeholder.*plain author "Maria"/);
        expect(() => save(zip, cut(a1, [1, 0]))).toThrow(/would land on A2.*no matching tc= placeholder/);
        expect(text(save(zip, cut(a1)), THREADS)).toBe(text(zip, THREADS));
    });

    it('does not guess which sheet owns a primary even if the cut sheet has no thread link', () => {
        const zip = fixture();
        patch(zip, RELS, link(`${MS}/threadedComment`, THREADS, 'rIdT1'), '');
        other_sheet(zip, link(`${MS}/threadedComment`, THREADS));
        expect(() => save(zip)).toThrow(/threaded comment on another worksheet/);
        // An unrelated plain move needs no workbook-wide thread scan.
        zip.replace(THREADS, Buffer.from('<broken>'));
        expect(text(save(zip, cut(a1)), THREADS)).toBe('<broken>');
    });

    it('reserves an unresolved cross-sheet thread location for both sources and destinations', () => {
        const zip = fixture();
        patch(zip, COMMENTS, 'ref="B2" authorId="1"', 'ref="B2" authorId="0"');
        another_placeholder(zip);
        expect(() => save(zip)).toThrow(/no matching tc= placeholder/);
        expect(() => save(zip, cut(a1, b2))).toThrow(/would land on B2.*no matching tc= placeholder/);
    });

    it('rejects shared or multiply linked thread parts, including aliases of a different type', () => {
        const zip = fixture();
        const alias = link('urn:image', '../threadedComments/THREADED%43omment1.xml');
        other_sheet(zip, alias);
        expect(() => save(zip)).toThrow(/another worksheet shares/);
        const twice = fixture();
        patch(twice, RELS, '</Relationships>', alias + '</Relationships>');
        expect(() => save(twice)).toThrow(/linked twice/);
    });

    it('refuses ambiguous membership or unusable member refs without guessing from a cell', () => {
        for (const [from, to] of [
            [`id="${guid(4)}"`, `id="${root}"`],
            [`id="${guid(4)}"`, 'id="bad"'],
            [`parentId="${root}"`, `parentId="${guid(4)}"`],
            ["ref='B2'", "ref=''"],
            ["ref='B2'", "ref='A1' ref='B2'"],
            ["ref='B2'", "ref='XFE1'"],
        ]) {
            const zip = fixture();
            patch(zip, THREADS, from, to);
            expect(() => save(zip)).toThrow(from.startsWith('ref=') ? /unreadable ref/ : /ambiguous ids, parents or refs/);
            expect(text(save(zip, cut(g7)), THREADS)).toContain("ref='C10'");
        }
        const duplicate = fixture();
        add_threads(duplicate, 2, message(root, 'invalid'));
        expect(() => save(duplicate)).toThrow(/ambiguous ids/);
        const split = fixture();
        add_threads(split, 2, message(guid(6), 'H20', root));
        expect(() => save(split)).toThrow(/ambiguous ids/);
    });

    it('checks author links and the integrity of the XML before splicing', () => {
        for (const [from, to] of [['authorId="1"', 'authorId="2.0"'], [`tc=${root}`, `tc=${root} tc=${other}`]]) {
            const zip = fixture();
            patch(zip, COMMENTS, from, to);
            expect(() => save(zip)).toThrow(/placeholder|ambiguous/);
        }
        for (const [from, to] of [[NS, 'urn:other'], ['</tc:ThreadedComments>', ''],
            ['<tc:threadedComment ', '<wrapper><tc:threadedComment ']]) {
            const zip = fixture();
            patch(zip, THREADS, from, to);
            expect(() => save(zip)).toThrow(/could not read/);
        }
        const invalid = fixture();
        invalid.replace(THREADS, Buffer.concat([invalid.read(THREADS)!, Buffer.from([0xff])]));
        expect(() => save(invalid)).toThrow(/UTF-8/);
        const missing = fixture();
        missing.remove(THREADS);
        expect(() => save(missing)).toThrow(/could not read/);
    });

    it('refuses a missing box when an unclaimed shape could belong to the thread', () => {
        const zip = fixture();
        patch(zip, VML, '<x:Row>1</x:Row><x:Column>1', '<x:Row>100</x:Row><x:Column>1');
        expect(() => save(zip)).toThrow(/a drawing/);
    });

    it('distinguishes an absent box from one hidden in an unsupported wrapper', () => {
        const absent = fixture();
        const b2_shape = /<v:shape id="_x0000_s1027"[\s\S]*?<\/v:shape>/;
        patch(absent, VML, b2_shape, '');
        expect(text(save(absent), VML)).toBe(text(absent, VML));
        const hidden = fixture();
        patch(hidden, VML, b2_shape, '<v:group>$&</v:group>');
        expect(() => save(hidden)).toThrow(/a drawing/);
    });

    it('counts duplicate IDs on another sheet even when its ref is unusable', () => {
        const zip = fixture();
        other_sheet(zip, link(`${MS}/threadedComment`, '../other.xml'));
        zip.add('/xl/other.xml', Buffer.from(records(message(guid(4), 'invalid'))));
        expect(() => save(zip)).toThrow(/ambiguous ids/);
        expect(text(save(zip, cut(g7)), THREADS)).toContain("ref='C10'");
    });

    it('moves many primaries and interleaved replies in one part with XML comments between records', () => {
        const zip = fixture();
        no_boxes(zip);
        const count = 3000;
        const ids = Array.from({ length: count }, (_, i) => guid(i + 100));
        const authors = ids.map((id) => `<author>tc=${id}</author>`).join('');
        const comments = ids.map((_, i) => `<comment ref="K${i + 1}" authorId="${i}"><text><t>Copy</t></text></comment>`).join('');
        zip.replace(COMMENTS, Buffer.from(`<comments xmlns="${MAIN}"><authors>${authors}</authors>`
            + `<commentList>${comments}</commentList></comments>`));
        const content = ids.map((id, i) => message(guid(i + count + 100), 'K1', id))
            .concat(ids.map((id, i) => message(id, `K${i + 1}`)))
            .join('<!-- <tc:threadedComment ref="Z1"/> -->');
        zip.replace(THREADS, Buffer.from(records(content)));
        const saved = save(zip, ids.flatMap((_, i) => cut([i, 10], [i, 11])));
        const expected = ids.map((id, i) => message(guid(i + count + 100), `L${i + 1}`, id))
            .concat(ids.map((id, i) => message(id, `L${i + 1}`)))
            .join('<!-- <tc:threadedComment ref="Z1"/> -->');
        expect(text(saved, THREADS)).toBe(records(expected));
    });

    it('moves a thread while preserving an opaque extension whose local name matches a record', () => {
        const zip = fixture();
        const payload = '<tc:extLst><x:ext xmlns:x="' + MAIN + '" uri="urn:test">'
            + '<add:threadedComment xmlns:add="urn:test">opaque</add:threadedComment><tc:threadedComment/></x:ext></tc:extLst>';
        patch(zip, THREADS, '</tc:threadedComment>', payload + '</tc:threadedComment>');
        const saved = save(zip);
        expect(text(saved, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
    });

    it('inserts an omitted ref only when moving the primary, including on a self-closing member', () => {
        const zip = fixture();
        patch(zip, THREADS, " ref='B2'", '');
        const empty = `<tc:threadedComment personId="${person}" id="${root}" />`;
        patch(zip, THREADS, message(root, 'B2'), empty);
        const saved = save(zip);
        expect(text(saved, COMMENTS)).toContain('ref="C10" authorId="1"');
        expect(text(saved, THREADS)).toBe(text(zip, THREADS)
            .replace('00Z"><tc:text>', '00Z" ref="C10"><tc:text>')
            .replace(empty, empty.replace(' />', ' ref="C10" />'))
            .replaceAll("ref='B2'", "ref='C10'"));
        expect(text(save(saved, cut(c10, [2, 4])), THREADS)).toBe(text(saved, THREADS).replaceAll('C10', 'E3'));
    });

    it('moves a proven secondary with a schema-optional missing ref on its original thread', () => {
        const zip = fixture();
        copy_to_d5(zip);
        patch(zip, THREADS, " ref='B2'", '');
        const saved = save(zip, cut([4, 3], [0, 1]));
        expect(text(saved, COMMENTS)).toContain('ref="B1" authorId="1"');
        expect(text(saved, THREADS)).toBe(text(zip, THREADS));
    });

    it('does not mistake different percent-encoded non-ASCII part names for aliases', () => {
        const zip = fixture();
        const upper = '/xl/threadedComments/%C3%89.xml';
        const lower = '/xl/threadedComments/%C3%A9.xml';
        zip.add(upper, zip.read(THREADS)!);
        zip.remove(THREADS);
        patch(zip, RELS, THREADS, upper);
        patch(zip, TYPES, THREADS, upper);
        const id = guid(8);
        const secondComments = '/xl/comments2.xml';
        other_sheet(zip, link(MS + '/threadedComment', lower)
            + link('http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments', secondComments, 'rId100'));
        zip.add(lower, Buffer.from(records(message(id, 'E9'))));
        zip.add(secondComments, Buffer.from('<comments xmlns="' + MAIN + '"><authors><author>tc=' + id
            + '</author></authors><commentList><comment ref="E9" authorId="0"><text><t>Copy</t></text>'
            + '</comment></commentList></comments>'));
        patch(zip, TYPES, '</Types>',
            '<Override PartName="' + lower + '" ContentType="application/vnd.ms-excel.threadedcomments+xml"/>'
            + '<Override PartName="' + secondComments + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/></Types>');
        const saved = save(zip);
        expect(text(saved, upper)).toContain("ref='C10'");
        expect(text(saved, lower)).toBe(text(zip, lower));
    });

    const via_c10 = ([row, col]: Cell): XlsxCellEdit[] => [
        cut()[0],
        { row: 9, col: 2, value: '', valueEditOrder: 2, movedFrom: { row: 1, col: 1, order: 1 } },
        { row, col, value: 'hello', valueEditOrder: 2, movedFrom: { row: 9, col: 2, order: 2 } },
    ];

    it('checks a stray VML box on an intermediate landing only when the note ends away', () => {
        const zip = fixture();
        patch(zip, VML, '<x:Row>4</x:Row><x:Column>3', '<x:Row>9</x:Row><x:Column>2');
        expect(() => save(zip)).toThrow(/would land on C10.*note box/);
        expect(() => save(zip, via_c10([9, 3]))).toThrow(/would land on C10.*note box/);
        const back = save(zip, via_c10(b2));
        for (const path of [COMMENTS, THREADS, VML]) expect(back.read(path)).toEqual(zip.read(path));
        const mixed = save(zip, [...via_c10(b2), ...cut(g7, [2, 6])]);
        const single = save(zip, cut(g7, [2, 6]));
        for (const path of [COMMENTS, THREADS, VML]) expect(mixed.read(path)).toEqual(single.read(path));
    });

    it('skips an unreadable drawing when every moved note returns home', () => {
        const zip = fixture();
        zip.replace(VML, Buffer.from('<broken>'));
        const saved = save(zip, via_c10(b2));
        for (const path of [COMMENTS, THREADS, VML]) expect(saved.read(path)).toEqual(zip.read(path));
        expect(() => save(zip)).toThrow(/a drawing/);
    });

    it('reads XML character data in VML coordinates and checks encoded intermediate landings', () => {
        const zip = fixture();
        const encoded = '<x:Row>&#52;</x:Row><x:Column>&#x33;</x:Column>';
        patch(zip, VML, '<x:Row>4</x:Row><x:Column>3</x:Column>', encoded);
        const back = save(zip, via_c10(b2));
        for (const path of [COMMENTS, THREADS, VML]) expect(back.read(path)).toEqual(zip.read(path));
        expect(text(save(zip), VML)).toContain(encoded);
        expect(text(save(zip, cut([4, 3])), VML)).toContain('<x:Row>9</x:Row><x:Column>2</x:Column>');
        patch(zip, VML, encoded, '<x:Row>&#57;</x:Row><x:Column>&#x32;</x:Column>');
        expect(() => save(zip, via_c10([9, 3]))).toThrow(/would land on C10.*note box/);
    });

    it('updates only the effective margin per axis, once per hop', () => {
        const zip = fixture();
        const declarations = 100;
        const hops = 100;
        patch(zip, VML, 'margin-top:7.5pt;', 'margin-top:1px;'.repeat(declarations));
        const edits: XlsxCellEdit[] = [{ row: 1, col: 1, value: '' }];
        for (let order = 1; order <= hops; order++) {
            edits.push({
                row: order + 1,
                col: 1,
                value: order === hops ? 'hello' : '',
                valueEditOrder: order + 1,
                movedFrom: { row: order, col: 1, order },
            });
        }

        const original = Number.prototype.toFixed;
        let calls = 0;
        Number.prototype.toFixed = function (digits) {
            if (digits === 15) calls++;
            return original.call(this, digits);
        };
        try {
            const saved = save(zip, edits);
            expect(text(saved, THREADS)).toContain("ref='B102'");
            expect(text(saved, VML)).toContain('margin-top:1px;'.repeat(declarations - 1) + 'margin-top:2034px;');
        } finally {
            Number.prototype.toFixed = original;
        }
        expect(calls).toBeLessThanOrEqual(hops + 1);
    });

    it('ignores foreign records while detecting a live record hidden under a wrapper', () => {
        const zip = fixture();
        patch(zip, COMMENTS, '</comments>', '<extLst><ext uri="vendor"><comment xmlns="urn:vendor"/></ext></extLst></comments>');
        patch(zip, THREADS, '</tc:ThreadedComments>',
            '<wrapper xmlns:tc="urn:vendor"><tc:threadedComment/></wrapper></tc:ThreadedComments>');
        expect(text(save(zip), THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
        patch(zip, THREADS, '</tc:ThreadedComments>',
            `<wrapper><nested>${message(guid(50), 'B2', root)}</nested></wrapper></tc:ThreadedComments>`);
        expect(() => save(zip)).toThrow(/could not read/);
    });

    it('isolates an unmatched thread without a ref from unrelated cuts', () => {
        const zip = fixture();
        patch(zip, THREADS, '</tc:ThreadedComments>',
            message(guid(50), 'A3').replace(" ref='A3'", '') + '</tc:ThreadedComments>');
        expect(text(save(zip, cut([2, 2])), THREADS)).toBe(text(zip, THREADS));
        expect(text(save(zip, cut(a1)), THREADS)).toBe(text(zip, THREADS));
        expect(text(save(zip), THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
    });

    it('keeps self-contained copies of a thread independent across worksheets', () => {
        const zip = fixture();
        another_placeholder(zip);
        patch(zip, '/xl/worksheets/_rels/sheet2.xml.rels', '</Relationships>',
            link(`${MS}/threadedComment`, '../other.xml', 'rId100') + '</Relationships>');
        zip.add('/xl/other.xml', Buffer.from(records(message(root, 'E9') + message(guid(4), 'E9', root))));
        const saved = save(zip);
        expect(text(saved, THREADS)).toBe(text(zip, THREADS).replaceAll("ref='B2'", "ref='C10'"));
        expect(text(saved, '/xl/other.xml')).toBe(text(zip, '/xl/other.xml'));
        expect(text(saved, '/xl/comments2.xml')).toBe(text(zip, '/xl/comments2.xml'));
    });

    it('leaves an unrelated corrupt threaded part alone when moving a local pair', () => {
        const zip = fixture();
        other_sheet(zip, link(`${MS}/threadedComment`, '../other.xml'));
        zip.add('/xl/other.xml', Buffer.from('<broken>'));
        const saved = save(zip);
        expect(text(saved, THREADS)).toContain("ref='C10'");
        expect(text(saved, '/xl/other.xml')).toBe('<broken>');
    });

    it('leaves an unrelated corrupt legacy comments part alone when moving a local pair', () => {
        const zip = fixture();
        another_placeholder(zip);
        zip.replace('/xl/comments2.xml', Buffer.from('<broken>'));
        const saved = save(zip);
        expect(text(saved, THREADS)).toContain("ref='C10'");
        expect(text(saved, '/xl/comments2.xml')).toBe('<broken>');
    });

    it('moves an unrelated legacy note without a usable author index', () => {
        for (const author of ['', ' authorId="99"']) {
            const zip = fixture();
            patch(zip, COMMENTS, 'ref="A1" authorId="0"', 'ref="A1"' + author);
            expect(text(save(zip, cut(a1)), COMMENTS)).toContain('ref="C10"' + author);
        }
    });

    it('identifies both the worksheet and the missing or unreadable annotation part', () => {
        for (const path of [COMMENTS, THREADS, VML]) {
            for (const replacement of [null, Buffer.from('<broken>'), Buffer.from([0xff])]) {
                const zip = fixture();
                if (replacement === null) zip.remove(path);
                else zip.replace(path, replacement);
                expect(() => save(zip)).toThrow(/Notes/);
                expect(() => save(zip)).toThrow(path);
            }
        }
    });
});
