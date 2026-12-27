# Writes the .rds and .rda fixtures of r-source.test.ts beside this script:
#   Rscript src/test/fixtures/r/make.R
# Every value is synthetic. Needs haven, bit64, hms and arrow.
file <- sub("--file=", "", grep("--file=", commandArgs(), value = TRUE))
setwd(dirname(normalizePath(file)))

types <- data.frame(
  int = c(1L, NA, -3L),
  dbl = c(1.5, NA, NaN),
  big = c(1e22, Inf, -Inf),
  chr = c("a", NA, ""),
  utf = c("é", "日本", "NA"),
  lgl = c(TRUE, FALSE, NA),
  fct = factor(c("low", "high", NA), levels = c("low", "high")),
  day = as.Date(c("2024-03-01", NA, "1960-02-29")),
  stringsAsFactors = FALSE
)
types$lat <- iconv(c("caf\u00e9", "x", "y"), "UTF-8", "latin1")
types$ord <- factor(c("b", "a", "b"), levels = c("a", "b"), ordered = TRUE)
types$zoned <- as.POSIXct(c(1709301600, 0, NA), origin = "1970-01-01", tz = "America/New_York")
types$micro <- as.POSIXct(c(1709301600.123456, 0, NA), origin = "1970-01-01", tz = "UTC")
types$gap <- as.difftime(c(1, NA, 2.5), units = "hours")
types$clock <- hms::hms(c(3661, NA, 0))
types$i64 <- bit64::as.integer64(c("9007199254740993", NA, "-5"))
types$cpl <- complex(real = c(1, NA, 0), imaginary = c(-2, 0, 1.5))
types$raw <- as.raw(c(0, 15, 255))
types$answer <- haven::labelled(c(1, 0, haven::tagged_na("a")), c(No = 0, Yes = 1, Refused = haven::tagged_na("a")),
                                label = "Did you answer?")
types$scaled <- scale(1:3)
types$nested <- list(1, "b", NULL)
types$wide <- matrix(1:6, 3)
for (how in c("gzip", "bzip2", "xz", "zstd")) saveRDS(types, paste0("types_", how, ".rds"), compress = how)
saveRDS(types, "types_plain.rds", compress = FALSE)
saveRDS(types, "types_v2.rds", version = 2)
saveRDS(types, "types_ascii.rds", ascii = TRUE, compress = FALSE)
writeBin(serialize(types, NULL, ascii = NA), "types_hex.rds")

# Long enough for several bzip2 and LZMA2 blocks.
n <- 120000
set.seed(1)
long <- data.frame(id = seq_len(n), text = as.character(seq_len(n)), value = round(rnorm(n), 1),
                   group = sample(c("north", "south"), n, TRUE), same = "same")
saveRDS(long, "long_xz.rds", compress = "xz")
saveRDS(long, "long_bzip2.rds", compress = "bzip2")

cars <- data.frame(mpg = c(21, 22.8), cyl = c(6, 4), row.names = c("Mazda RX4", "Datsun 710"))
grid <- matrix(c(1.5, NA, 3, 4), 2, dimnames = list(c("r1", "r2"), c("a", "b")))
plain <- matrix(1:6, 2)
# R keeps as.character(1:3) as three numbers until something reads it.
compact <- structure(list(structure(c(3L, 1L), levels = as.character(1:3), class = "factor")),
                     names = as.character(7L:7L), row.names = as.character(1:2), class = "data.frame")
model <- lm(mpg ~ cyl, cars)
f <- compiler::cmpfun(function(x, ...) { for (i in x) print(i); x + 1 })
env <- new.env()
assign("self", env, env)
note <- "hello"
save(cars, grid, model, f, env, plain, note, compact, file = "objects.rda")
save(cars, file = "one.rda", version = 2)
rows <- data.frame(x = c(10, 40, 50), row.names = c(-18L, 0L, 4L))
subset <- data.frame(x = 1:4)[c(2, 4), , drop = FALSE]
renumbered <- data.frame(x = 5:6, row.names = 1:2)
save(rows, subset, renumbered, file = "rows.rda")
saveRDS(data.frame(g = structure(c(1L, 2L, NA), levels = c("red", NA), class = "factor")), "na_level.rds")
saveRDS(list(first = cars, second = grid, 7, cars), "list.rds")
saveRDS(model, "model.rds")
saveRDS(data.frame(), "empty.rds")

# Vectors R or arrow keeps in a form of its own (ALTREP).
ids <- data.frame(int = 1:3, id = as.character(c(4111111111111111, 1e5, 0.1 + 0.2)))
options(scipen = 999, OutDec = ",")
ids$fixed <- as.character(c(1e5, 1e-5, 1e22))
options(scipen = 0, OutDec = ".")
dims <- 1:6
dim(dims) <- 2:3
wide <- as.data.frame(matrix(1:100, 1))
wide[["V1"]] <- 7L
# As R wraps a long list or vector it would otherwise copy.
wide <- .Internal(wrap_meta(wide, NA_integer_, TRUE))
parquet <- tempfile()
arrow::write_parquet(data.frame(i = 1:3, d = c(1.5, NA, 3), s = c("a", NA, "c"), f = factor(c("x", "y", "x"))), parquet)
arrow <- arrow::read_parquet(parquet)
deep <- quote(1)
for (i in 1:3000) deep <- call("+", deep, 1)
steps <- data.frame(f = structure(1:3, levels = c("x", "y", "z"), class = "factor"))
save(ids, dims, wide, arrow, steps, deep, file = "altrep.rda")

infinite <- data.frame(x = c(-2, -10, -Inf, 1.5, NA, 1.11, Inf), t = hms::hms(c(-60, 90000, 1.5, 0, 0, 0, 0)))
labels <- structure(matrix(1:4, 2), labels = c(one = 1L, four = 4L))
coded <- data.frame(x = haven::labelled(c("1", "2")), f = structure(c(2000001L, 1L), levels = as.character(1:2000001), class = "factor"))
attr(coded$x, "labels") <- structure(as.character(c(1, 2)), names = c("one", "two"))
halves <- data.frame(i = 1:4, s = as.character(c(100000000000000.5, 12345678901234.25, 518737749714852.5, 0.5)))
options(scipen = 999)
halves$tiny <- as.character(c(1e-101, -1.5e-120, 0.25, 1))
options(scipen = 0)
save(infinite, labels, coded, halves, file = "values.rda")
# What is beside a table, in numbers that would not fit in memory if they were kept.
table <- data.frame(ok = 1:2)
setClass("Shape", representation(rings = "list", area = "numeric"))
rings <- lapply(1:300, function(i) list(1L, 2, "a"))
beside <- c(rep(list(1:2), 101000), rep(list(new("Shape", rings = rings, area = 1)), 20))
save(beside, table, file = "beside.rda", compress = "xz")
saveRDS(setNames(rep(list(matrix(1)), 5000), rep("x", 5000)), "many.rds")
