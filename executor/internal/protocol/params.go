package protocol

import (
	"fmt"
	"reflect"
	"strings"
)

// DecodeParams fills a generated params type the way the executor has always
// read request params: a value of the wrong JSON type counts as absent, a
// fractional number in an integer field is truncated toward zero, null leaves
// the field unset (a Nullable field records it as a present null), and array
// or map elements of the wrong type are skipped. Unknown properties are
// ignored. Handlers that reject a malformed value outright check the raw
// params themselves, as before.
//
// Unlike Decode it never fails on a value, so moving a handler from the old
// stringParam/intParam/boolParam helpers to a generated type keeps its
// behaviour. It sets fields directly rather than re-encoding JSON, so large
// base64 payloads are not copied.
//
// It returns the top-level properties it stored. A handler that applies a
// default when a required number is absent or unusable checks it there, since a
// required field is a plain value whose zero can't say so.
func DecodeParams(params map[string]any, out any) (Assigned, error) {
	dst := reflect.ValueOf(out)
	if dst.Kind() != reflect.Pointer || dst.IsNil() || dst.Elem().Kind() != reflect.Struct {
		return nil, fmt.Errorf("DecodeParams needs a pointer to a struct, got %T", out)
	}
	dst = dst.Elem()
	dst.SetZero()
	assigned := Assigned{}
	fillStruct(dst, params, assigned)
	return assigned, nil
}

// Assigned holds the JSON names of the top-level properties DecodeParams stored.
type Assigned map[string]bool

var nullableFieldType = reflect.TypeFor[nullableField]()

func fillStruct(dst reflect.Value, src map[string]any, assigned Assigned) {
	t := dst.Type()
	for i := range t.NumField() {
		field := t.Field(i)
		if !field.IsExported() {
			continue
		}
		name := jsonName(field)
		if name == "" {
			continue
		}
		raw, present := src[name]
		if !present {
			continue
		}
		if assign(dst.Field(i), raw) && assigned != nil {
			assigned[name] = true
		}
	}
}

func jsonName(field reflect.StructField) string {
	tag, ok := field.Tag.Lookup("json")
	if !ok {
		return field.Name
	}
	name, _, _ := strings.Cut(tag, ",")
	if name == "-" {
		return ""
	}
	if name == "" {
		return field.Name
	}
	return name
}

// assign stores raw into dst and reports whether it did. A value it cannot
// store leaves dst as it was.
func assign(dst reflect.Value, raw any) bool {
	if dst.CanAddr() && dst.Addr().Type().Implements(nullableFieldType) {
		n := dst.Addr().Interface().(nullableField)
		if raw == nil {
			n.setNull()
			return true
		}
		value := reflect.New(n.elemType()).Elem()
		if !assign(value, raw) {
			return false
		}
		n.setValue(value)
		return true
	}
	if raw == nil {
		return false
	}
	switch dst.Kind() {
	case reflect.Pointer:
		value := reflect.New(dst.Type().Elem())
		if !assign(value.Elem(), raw) {
			return false
		}
		dst.Set(value)
		return true
	case reflect.Interface:
		v := reflect.ValueOf(raw)
		if !v.Type().AssignableTo(dst.Type()) {
			return false
		}
		dst.Set(v)
		return true
	case reflect.String:
		s, ok := raw.(string)
		if ok {
			dst.SetString(s)
		}
		return ok
	case reflect.Bool:
		b, ok := raw.(bool)
		if ok {
			dst.SetBool(b)
		}
		return ok
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n, ok := integer(raw)
		if ok {
			dst.SetInt(n)
		}
		return ok
	case reflect.Float32, reflect.Float64:
		f, ok := float(raw)
		if ok {
			dst.SetFloat(f)
		}
		return ok
	case reflect.Slice:
		items, ok := raw.([]any)
		if !ok {
			return false
		}
		out := reflect.MakeSlice(dst.Type(), 0, len(items))
		for _, item := range items {
			value := reflect.New(dst.Type().Elem()).Elem()
			if assign(value, item) {
				out = reflect.Append(out, value)
			}
		}
		dst.Set(out)
		return true
	case reflect.Map:
		entries, ok := raw.(map[string]any)
		if !ok || dst.Type().Key().Kind() != reflect.String {
			return false
		}
		out := reflect.MakeMapWithSize(dst.Type(), len(entries))
		for key, entry := range entries {
			value := reflect.New(dst.Type().Elem()).Elem()
			if assign(value, entry) {
				out.SetMapIndex(reflect.ValueOf(key).Convert(dst.Type().Key()), value)
			}
		}
		dst.Set(out)
		return true
	case reflect.Struct:
		entries, ok := raw.(map[string]any)
		if !ok {
			return false
		}
		fillStruct(dst, entries, nil)
		return true
	default:
		return false
	}
}

// integer reads a JSON number (float64 after decoding; int and int64 from Go
// callers) the way intParam did: truncated toward zero.
func integer(raw any) (int64, bool) {
	switch v := raw.(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	default:
		return 0, false
	}
}

func float(raw any) (float64, bool) {
	switch v := raw.(type) {
	case float64:
		return v, true
	case int64:
		return float64(v), true
	case int:
		return float64(v), true
	default:
		return 0, false
	}
}
