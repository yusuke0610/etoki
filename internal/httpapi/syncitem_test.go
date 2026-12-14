package httpapi

import (
	"testing"

	"github.com/yusuke0610/etoki/port"
)

// 種別と親を設定し終えたかは 3 通りに写す（ADR 0139）。**記録していない行を
// false に倒さない。** 倒すと、列を足す前の項目すべてに打ち手の無い印が出る。
func TestToSyncItem_Fields(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name   string
		fields port.FieldsResult
		want   *bool
	}{
		{"設定し終えた", port.FieldsSet, new(true)},
		{"設定し終えなかった", port.FieldsNotSet, new(false)},
		{"記録していない", port.FieldsUnknown, nil},
	} {
		got := toSyncItem(port.SyncItem{Fields: tc.fields}).FieldsSet
		switch {
		case tc.want == nil && got != nil:
			t.Errorf("%s: fieldsSet = %v, want 省略", tc.name, *got)
		case tc.want != nil && got == nil:
			t.Errorf("%s: fieldsSet を省略した, want %v", tc.name, *tc.want)
		case tc.want != nil && *got != *tc.want:
			t.Errorf("%s: fieldsSet = %v, want %v", tc.name, *got, *tc.want)
		}
	}
}
