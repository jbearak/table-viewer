# Parquet files

Table Viewer opens `.parquet` files as read-only tables, in the VS Code
extension and in the desktop app. You can sort, filter, hide columns,
highlight cells, and compare two files, as with any other table. Table
Viewer never writes to a Parquet file.

## What you see

Each column of the file is a column of the table, in the file's order.

- **Files written from Stata data** (by `@jbearak/dta-parser` or
  datakit) keep what the `.dta` file said: value labels, display
  formats, and the missing values `.a` to `.z`. With **Formatting** on,
  cells show labels and formats; with it off, the stored values.
- **Files from other libraries** (pyarrow, pandas, polars, DuckDB, arrow
  for R, and others) show their own types:

| column | stored value (Formatting off) | shown (Formatting on) |
|---|---|---|
| number | `3.25` | `3.25` |
| 64-bit integer | every digit, also past 2^53 | the same |
| true/false | `1` or `0` | `true` or `false` |
| date | days since 1970 | `2024-03-01` |
| timestamp with a time zone | the count of its unit since 1970 | `2024-03-01T09:00:00.123456-05:00[America/New_York]` |
| timestamp without a zone | the count | `2024-03-01T14:00:00.123456` |
| time of day | the count since midnight | `14:00:00.123456` |
| text, or a categorical | the text | the text |
| binary | its size and first 32 bytes, in hex | the same |
| decimal | the number; past 15 digits, every digit as text | the same |
| 16-bit float | the number | the same |
| geometry or geography | its size and first 32 bytes, in hex | the same |

A timestamp shows as many fraction digits as its unit has: 3 for
milliseconds, 6 for microseconds, and 9 for nanoseconds. A value too
far from 1970 for a date shows its count.

**Empty cells.** A missing number, date, or time shows as `.`, as in
Stata. A missing text, categorical, or binary value shows as an empty
cell, and compares as different from a text value that is an empty
string.

**Column header tooltip.** Hovering over a column header shows, one per
line: the variable label (for files written from Stata data); the type,
with Parquet's physical and logical type and the compression; the value
label set; and, from the file's footer, the number of nulls and the
range, as "between <min> and <max>". The footer gives these without
reading any rows. The count is shown only when every row group records
one, and the range only when every row group records both bounds; a
writer may record bounds that are not values in the column, which is why
it says "between". The range is shown for numbers, dates, times,
timestamps, and text, formatted as the cells are (text in quotes), but
not for binary values, or for text longer than 64 characters. In a very
wide file, columns past the first 1 MiB of these details show none.

**Columns that are not shown.** Lists, maps, and structs, and INTERVAL
columns, are left out of the table, and a warning names them when the
file opens.

**Unusual files.** Text that is not valid UTF-8 shows with each bad byte
replaced by `�`. A column whose type annotation does not fit how it is
stored (such as a UUID stored as a 32-bit integer) shows as it is
stored, and a warning names it. An INT96 timestamp (written by Spark,
Impala, and older pyarrow) before 1677 or after 2262 cannot be shown in
nanoseconds: the rows around it do not show, and an error names the
row, rather than a wrong date.

## Large files

Opening reads the file's footer, then hashes the file once so Table
Viewer can tell later whether it changed. Scrolling reads only the pages
the visible rows need. Sorting, filtering, and comparing read whole
columns, in chunks you can cancel between.

A file does not open when it has more than 2,000,000 rows, more than
10,000 columns, or more than 400,000 column chunks (columns times row
groups); when its footer is larger than 64 MiB, its rows average more
than 1 MiB, a dictionary page is larger than 16 MiB, or its Stata
metadata or value labels pass the same limits as for `.dta` files. The
message names the limit.

Comparing against a version in Git reads that version into memory, which
allows up to 1,000,000 rows and 256 columns, as for `.dta` files.

Wide files (hundreds of columns) scroll more slowly than the same data
as `.dta`: Parquet stores each column in compressed pages, so every
visible row needs a page from each column.

Sorted and filtered views of long files are slower than the file's own
order. Their rows are scattered through the file, and a screenful needs
pages from every column. After a jump it can take a few tenths of a
second to appear on a file of a million rows and many columns (about
0.1 s for 1,000,000 rows by 20 columns, and 0.4 s for 1,000,000 rows by
100 columns, on an Apple silicon Mac). Scrolling on from there is
quicker, because the next rows are read along with the ones on screen.
