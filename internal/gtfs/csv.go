package gtfs

import (
	"bufio"
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
)

// Row gives access to one CSV record by column name.
type Row interface{ Get(col string) string }

type row struct {
	index  map[string]int
	record []string
}

// Get returns the field in col, or "" when the file has no such column.
func (r *row) Get(col string) string {
	i, ok := r.index[col]
	if !ok || i >= len(r.record) {
		return ""
	}
	return r.record[i]
}

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

// ReadCSV streams r (BOM tolerated), calling fn per row with a column-name
// lookup. The row's backing memory is reused between calls. Rows with the
// wrong field count, or that fail to parse, are skipped and counted in the
// returned skipped total. An error from fn or a read failure stops reading.
func ReadCSV(r io.Reader, fn func(row Row) error) (skipped int, err error) {
	br := bufio.NewReaderSize(r, 1<<20)
	if head, perr := br.Peek(len(utf8BOM)); perr == nil && bytes.Equal(head, utf8BOM) {
		_, _ = br.Discard(len(utf8BOM))
	}
	cr := csv.NewReader(br)
	cr.FieldsPerRecord = -1
	cr.ReuseRecord = true

	var header []string
	for header == nil {
		rec, rerr := cr.Read()
		if rerr == io.EOF {
			return 0, nil
		}
		if rerr != nil {
			var pe *csv.ParseError
			if errors.As(rerr, &pe) {
				skipped++
				continue
			}
			return skipped, fmt.Errorf("read csv header: %w", rerr)
		}
		header = append([]string(nil), rec...)
	}
	index := make(map[string]int, len(header))
	for i, name := range header {
		index[name] = i
	}
	cur := &row{index: index}
	for {
		rec, rerr := cr.Read()
		if rerr == io.EOF {
			return skipped, nil
		}
		if rerr != nil {
			var pe *csv.ParseError
			if errors.As(rerr, &pe) {
				skipped++
				continue
			}
			return skipped, fmt.Errorf("read csv: %w", rerr)
		}
		if len(rec) != len(header) {
			skipped++
			continue
		}
		cur.record = rec
		if ferr := fn(cur); ferr != nil {
			return skipped, ferr
		}
	}
}
