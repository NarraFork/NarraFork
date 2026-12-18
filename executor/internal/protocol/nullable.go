package protocol

import (
	"bytes"
	"encoding/json"
	"reflect"
)

// Nullable is a property that may be absent, null or a value. The generator
// uses it for every nullable schema property so absent and null stay apart in
// both directions: Present is false for an absent property, and Value is nil
// for null. With the omitzero tag (optional properties) an absent field is not
// encoded; a present null is encoded as null.
type Nullable[T any] struct {
	Present bool
	Value   *T
}

// Null is a present null.
func Null[T any]() Nullable[T] { return Nullable[T]{Present: true} }

// Some is a present value.
func Some[T any](v T) Nullable[T] { return Nullable[T]{Present: true, Value: &v} }

// IsZero reports an absent property, so omitzero leaves it out.
func (n Nullable[T]) IsZero() bool { return !n.Present }

// IsNull reports a present null.
func (n Nullable[T]) IsNull() bool { return n.Present && n.Value == nil }

func (n Nullable[T]) MarshalJSON() ([]byte, error) {
	if n.Value == nil {
		return []byte("null"), nil
	}
	return json.Marshal(*n.Value)
}

func (n *Nullable[T]) UnmarshalJSON(data []byte) error {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		*n = Nullable[T]{Present: true}
		return nil
	}
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	*n = Nullable[T]{Present: true, Value: &v}
	return nil
}

// nullableField lets DecodeParams fill a Nullable without knowing T.
type nullableField interface {
	elemType() reflect.Type
	setNull()
	setValue(v reflect.Value)
}

func (n *Nullable[T]) elemType() reflect.Type { return reflect.TypeFor[T]() }

func (n *Nullable[T]) setNull() { *n = Nullable[T]{Present: true} }

func (n *Nullable[T]) setValue(v reflect.Value) {
	value := v.Interface().(T)
	*n = Nullable[T]{Present: true, Value: &value}
}
