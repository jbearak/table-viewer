"""openpyxl 3.1.5: cells a cut or copy moves from column B to column C.

Each row names its case in A, holds the source in B, and gives C (blank)
the destination's own number format. Rows 15-17 have no B cell: their
one-cell links supply the label the grid shows. Row 18's B is bold, filled
and bordered, its C italic; row 19's B is a formatted formula.
"""
from datetime import datetime
from pathlib import Path

import openpyxl
from openpyxl.styles import Border, Font, PatternFill, Side
from openpyxl.worksheet.hyperlink import Hyperlink

HERE = Path(__file__).parent

ROWS = [
    # name, value, source format, destination format
    ('percent', 1 / 3, '0.00%', '0.00%'),
    ('sixteen digits', 1234567890123456, 'General', 'General'),
    ('fine decimal', 1.000000000000001, '0.00', '0.00'),
    ('true', True, 'General', 'General'),
    ('false', False, 'General', 'General'),
    ('date to General', datetime(2024, 3, 15, 17, 45, 30), 'yyyy-mm-dd', 'General'),
    ('serial 60', 60, 'yyyy-mm-dd', 'yyyy-mm-dd'),
    ('sub-ms date', 45366.73993055123, 'yyyy-mm-dd hh:mm:ss', 'yyyy-mm-dd hh:mm:ss'),
    ('number to text format', 123.4567, 'General', '@'),
    ('string 1e3', '1e3', 'General', 'General'),
    ('string padded', ' 123 ', 'General', 'General'),
    ('string date', '2024-03-15', 'General', 'mm/dd/yyyy'),
    ('blank styled', None, 'General', 'General'),
    ('plain number', 42, 'General', 'General'),
]


def build():
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = 'Data'
    for index, (name, value, source_format, destination_format) in enumerate(ROWS, start=1):
        sheet.cell(index, 1, name)
        source = sheet.cell(index, 2, value)
        source.number_format = source_format
        sheet.cell(index, 3).number_format = destination_format
        if value is None:
            source.fill = PatternFill('solid', fgColor='33CC33')
    sheet.cell(15, 1, 'label B15')
    sheet.cell(16, 1, 'label B16:B16')
    sheet.cell(17, 1, 'label 123')
    # openpyxl writes a cell's link with the cell's own ref; rewriting the
    # ref after it is attached leaves B15:B17 with no cell, only a link.
    for row, ref, display in ((15, 'B15', '1e3'), (16, 'B16:B16', '1e3'), (17, 'B17', '123')):
        anchor = sheet.cell(row, 1)
        anchor.hyperlink = Hyperlink(ref=anchor.coordinate, location='Data!A1', display=display, tooltip='Go')
        anchor.hyperlink.ref = ref

    sheet.cell(18, 1, 'styled')
    styled = sheet.cell(18, 2, 7.25)
    styled.number_format = '0.0'
    styled.font = Font(bold=True)
    styled.fill = PatternFill('solid', fgColor='FFFF00')
    styled.border = Border(bottom=Side(style='thin'))
    sheet.cell(18, 3).font = Font(italic=True)
    sheet.cell(18, 3).number_format = '0.000'
    sheet.cell(19, 1, 'formula')
    sheet.cell(19, 2, '=B14*2').number_format = '0.0'
    sheet.cell(19, 3).number_format = '0.000'
    book.save(HERE / 'moved-types.xlsx')

    iso = openpyxl.Workbook()
    iso.iso_dates = True
    sheet = iso.active
    sheet.title = 'Data'
    sheet['A1'] = 'iso date'
    sheet['B1'] = datetime(2024, 3, 15, 17, 45, 30)
    sheet['B1'].number_format = 'yyyy-mm-dd'
    sheet['C1'].number_format = 'General'
    iso.save(HERE / 'moved-iso.xlsx')


build()
