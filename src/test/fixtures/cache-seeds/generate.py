"""Regenerate with XlsxWriter 3.3.5. Supply caches to exercise non-calculating readers."""
from pathlib import Path
import xlsxwriter

here = Path(__file__).parent
with xlsxwriter.Workbook(here / "seeds.xlsx") as book:
    first, data, last, results = [book.add_worksheet(n) for n in ("First", "Data", "Last", "Results")]
    first.write_number("A1", 2)
    data.write_number("A1", 3)
    data.write_number("A101", 5)
    last.write_number("A1", 4)
    for row, (formula, value) in enumerate([
        ('INDIRECT("Data!A101")', 5), ('OFFSET(Data!A1,100,0)', 5),
        ('TODAY()', 46000), ('NOW()', 46000), ('RAND()', 0.25), ('RANDBETWEEN(1,4)', 2),
        ('CELL("row",Data!A1)', 1), ('INFO("numfile")', 2), ('RTD("test",,"x")', 3),
        ('WEBSERVICE("https://example.invalid")', 4), ('_xlfn.STOCKHISTORY("x",1)', 5),
        ('MyFunc(3)', 6), ('A1+1', 6), ('SUM(Data!A2:A200)', 5), ('COUNTA(Data!A:A)', 2),
        ('SUM(First:Last!A1:A200)', 14), ('Data!A101+1', 6), ('A17+1', 7),
        ('LEN("NOW()")', 5), ('1+1', 2), ('SUM(Data!A1:A2)', 3)
    ]):
        results.write_formula(row, 0, '=' + formula, None, value)
    last.write_formula("B1", "=Results!A13+1", None, 7)

with xlsxwriter.Workbook(here / "outputs.xlsx") as book:
    data = book.add_worksheet("Data")
    data.write_column("A2", [2, 5, 8])
    data.write_array_formula("D2:D4", '{=INDIRECT("A2:A4")*2}', None, 4)
    data.write_number("D3", 10)
    data.write_number("D4", 16)
    data.write_formula("E3", "=D3", None, 10)
    data.write_formula("F3", "=E3+1", None, 11)
    data.write_formula("G3", "=SUM(D3:D4)", None, 26)
    data.write_number("H3", 80)
    other = book.add_worksheet("Other")
    other.write_formula("A1", "=Data!F3+1", None, 12)
    other.write_formula("B1", "=1+1", None, 2)

with xlsxwriter.Workbook(here / "single.xlsx") as book:
    data = book.add_worksheet("Data")
    data.write_column("A1", [2, 5])
    data.write_array_formula("B1:B1", "{=SUM(A1:A2)}", None, 7)
    data.write_formula("C1", "=B1*2", None, 14)
    data.write_formula("D1", "=NOW()", None, 42)
    data.write_formula("E1", "=1+1", None, 2)
