package rpc

import (
	"encoding/json"
	"testing"

	"github.com/narrafork/executor/internal/protocol"
)

func TestCapabilitiesAdvertiseExclusiveCreation(t *testing.T) {
	bytes, err := json.Marshal(AdvertisedCapabilities(Capabilities{}))
	if err != nil {
		t.Fatal(err)
	}
	var decoded Capabilities
	if err := json.Unmarshal(bytes, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{protocol.FeatureFsMkdirExclusiveV1, protocol.FeatureFsCreateBoundParentV1} {
		found := false
		for _, feature := range decoded.Features {
			if feature == required {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("exclusive creation feature %q was not advertised", required)
		}
	}
}
