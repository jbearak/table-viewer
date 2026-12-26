"""Writes levels_by_row_group.parquet: a categorical column whose row groups each have levels of their own.

    uv run --no-project --with pyarrow python make.py
"""
import os

import pyarrow as pa
import pyarrow.parquet as pq

schema = pa.schema([("s", pa.dictionary(pa.int32(), pa.string()))])
path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "levels_by_row_group.parquet")
with pq.ParquetWriter(path, schema, compression="zstd") as writer:
    for group in range(8):
        # Long ones only in the last three of its 8 groups of 1,000 rows.
        levels = ["a", "b"] if group < 5 else ["x" * 20_000, "y" * 20_000]
        codes = pa.array([row % 2 for row in range(1000)], pa.int32())
        writer.write_table(pa.table({"s": pa.DictionaryArray.from_arrays(codes, levels)}, schema=schema))
