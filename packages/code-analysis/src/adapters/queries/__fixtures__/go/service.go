package greetingsvc

import "fmt"

// Greeter formats friendly greetings for a named recipient.
type Greeter struct {
	Prefix string
}

// Greet returns a formatted greeting for name, delegating the templating
// work to formatGreeting so the two stay independently testable.
func (g *Greeter) Greet(name string) string {
	return formatGreeting(g.Prefix, name)
}

// formatGreeting builds the actual greeting string.
func formatGreeting(prefix, name string) string {
	return fmt.Sprintf("%s, %s!", prefix, name)
}
