// A realistic, un-trimmed Go module (not a minimal purpose-built fixture) used only by
// tree-sitter-code-parser.integration.test.ts.
package inventory

import (
	"errors"
	"fmt"
	"sync"
)

// ErrInsufficientStock is returned when a reservation would drive a SKU's
// available quantity negative.
var ErrInsufficientStock = errors.New("insufficient stock")

// Item describes one trackable SKU and its available quantity.
type Item struct {
	SKU       string
	Available int
}

// Store is an in-memory, mutex-guarded inventory store.
type Store struct {
	mu    sync.Mutex
	items map[string]*Item
}

// NewStore returns an empty Store.
func NewStore() *Store {
	return &Store{items: make(map[string]*Item)}
}

// Register adds a new SKU with its starting quantity.
func (s *Store) Register(sku string, quantity int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[sku] = &Item{SKU: sku, Available: quantity}
}

// Reserve decrements the available quantity for sku by quantity, returning
// ErrInsufficientStock if that would go negative.
func (s *Store) Reserve(sku string, quantity int) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	item, ok := s.items[sku]
	if !ok {
		return fmt.Errorf("unknown sku %q", sku)
	}
	if item.Available < quantity {
		return ErrInsufficientStock
	}
	item.Available -= quantity
	return nil
}

// Release returns quantity units of sku back to the available pool.
func (s *Store) Release(sku string, quantity int) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	item, ok := s.items[sku]
	if !ok {
		return fmt.Errorf("unknown sku %q", sku)
	}
	item.Available += quantity
	return nil
}

// Summary describes the current state of one SKU, for reporting.
type Summary struct {
	SKU       string
	Available int
}

// Snapshot returns a point-in-time summary of every registered SKU.
func (s *Store) Snapshot() []Summary {
	s.mu.Lock()
	defer s.mu.Unlock()

	summaries := make([]Summary, 0, len(s.items))
	for _, item := range s.items {
		summaries = append(summaries, describeItem(item))
	}
	return summaries
}

func describeItem(item *Item) Summary {
	return Summary{SKU: item.SKU, Available: item.Available}
}
