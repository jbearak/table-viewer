# R data files

Table Viewer opens `.rds` files (written by `saveRDS()`) and `.rda` files
(written by `save()`) as read-only tables, in the VS Code extension and in
the desktop app. You can sort, filter, hide columns, highlight cells, and
compare two files, as with any other table. R does not need to be
installed, nothing in the file is run, and Table Viewer never writes to it.

## What you see

Each data frame (tibbles and data.tables too) or matrix is a sheet.

- An `.rda` file has a sheet for each one it holds, with the object's name.
- An `.rds` file holds one object, so it opens as one table. If that object
  is a plain list of data frames or matrices, each is a sheet.

Models, functions, vectors, and other objects are not shown, and a warning
names them when the file opens. A file with no data frame or matrix does
not open, and the message says what it holds.

Row names come first, in a column called `row.names`, unless they are only
the numbers 1 to n that R gives rows without names. The rows of a subset keep the numbers they had, as in R,
and so have this column too.

| column | stored value (Formatting off) | shown (Formatting on) |
|---|---|---|
| numeric or integer | `3.25` | the same |
| logical | `TRUE` or `FALSE` | the same |
| character | the text | the same |
| factor | the level's text | the same |
| `Date` | days since 1970 | `2024-03-01` |
| `POSIXct` | seconds since 1970 | `2024-03-01T09:00:00-05:00[America/New_York]` |
| `hms` or `ITime` | seconds | `14:00:00`, or `-00:01:00` or `25:00:00` past a day |
| `difftime` | the number; its units are in the header tooltip | the same |
| `integer64` | every digit | the same |
| `haven_labelled` | the number or text | its label |

A `POSIXct` column with no time zone of its own shows in your computer's
time zone, as R prints it.

**Missing values.** `NA` and `NaN` show as `NA` and `NaN` with Formatting
on, and as empty cells with it off. Both count as empty when you sort and
filter. haven's tagged missing values show as in Stata, `.a` to `.z`, or as
their label. When comparing, a missing text is different from an empty one.

**Column header tooltip.** Hovering over a column header shows the variable
label, if there is one, and the column's type.

**Columns that are not shown.** List columns, and columns that are
themselves data frames or matrices of several columns, are left out of the
table, and a warning names them.

## Limits

The whole file is read into memory. A file does not open when it holds more
than 1 GiB once decompressed, when a table has more than 2,000,000 rows or
10,000 columns, or when its tables have more than 50,000,000 cells in all.
Up to 64 tables are shown.

Files compressed with gzip (R's default), bzip2, xz, or zstd open, as do
uncompressed files and those written with `ascii = TRUE`. Files from before
R 1.4.0 do not.
