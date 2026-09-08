package mathutil

import (
	m "math"
	_ "embed"
)

// Number describes any value this package can operate on.
type Number interface {
	Value() float64
}

// Rounding is a plain float64 definition, exercising the "type" declaration
// kind (neither struct nor interface).
type Rounding float64

// Accumulator sums values one at a time.
type Accumulator struct {
	total float64
}

// Add adds v to the running total (rounded to two decimal places) and
// returns the new total.
func (a Accumulator) Add(v float64) float64 {
	a.total = roundTo2(a.total + v)
	return a.total
}

// roundTo2 rounds f to two decimal places using the aliased math import.
func roundTo2(f float64) float64 {
	return m.Round(f*100) / 100
}
