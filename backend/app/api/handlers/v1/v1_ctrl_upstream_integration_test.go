package v1

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/sysadminsmedia/homebox/backend/internal/data/repo"
	"github.com/sysadminsmedia/homebox/backend/internal/sys/config"
)

func TestExtractEntityQueryPreservesSharedFilters(t *testing.T) {
	parentID := uuid.MustParse("11111111-1111-4111-8111-111111111111")
	typeID := uuid.MustParse("22222222-2222-4222-8222-222222222222")
	secondTypeID := uuid.MustParse("33333333-3333-4333-8333-333333333333")
	tagID := uuid.MustParse("44444444-4444-4444-8444-444444444444")
	secondTagID := uuid.MustParse("55555555-5555-4555-8555-555555555555")
	params := url.Values{
		"page":             {"2"},
		"pageSize":         {"25"},
		"q":                {"replacement filter"},
		"parentIds":        {parentID.String(), "invalid-parent"},
		"entityTypeIds":    {typeID.String(), "invalid-type", secondTypeID.String()},
		"tags":             {tagID.String(), "invalid-tag", secondTagID.String()},
		"negateTags":       {"true"},
		"matchAllTags":     {"true"},
		"onlyWithoutPhoto": {"true"},
		"onlyWithPhoto":    {"true"},
		"includeArchived":  {"true"},
		"filterChildren":   {"true"},
		"isLocation":       {"false"},
		"fields":           {"color=blue", "malformed", "serial=a=b"},
		"orderBy":          {"createdAt"},
		"orderDirection":   {"asc"},
	}

	got := extractEntityQuery(httptest.NewRequest(http.MethodGet, "/?"+params.Encode(), nil))
	isLocation := false
	want := repo.EntityQuery{
		Page:             2,
		PageSize:         25,
		Search:           "replacement filter",
		ParentIDs:        []uuid.UUID{parentID},
		EntityTypeIDs:    []uuid.UUID{typeID, secondTypeID},
		TagIDs:           []uuid.UUID{tagID, secondTagID},
		NegateTags:       true,
		MatchAllTags:     true,
		OnlyWithoutPhoto: true,
		OnlyWithPhoto:    true,
		IncludeArchived:  true,
		FilterChildren:   true,
		IsLocation:       &isLocation,
		Fields: []repo.FieldQuery{
			{Name: "color", Value: "blue"},
			{Name: "serial", Value: "a=b"},
		},
		OrderBy:        "createdAt",
		OrderDirection: "asc",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("extractEntityQuery() = %+v, want %+v", got, want)
	}
}

func TestExtractEntityQueryDefaultsAndAssetSearch(t *testing.T) {
	for _, tt := range []struct {
		name       string
		params     url.Values
		wantSearch string
		wantAsset  repo.AssetID
	}{
		{name: "absent filters"},
		{
			name: "invalid optional filters",
			params: url.Values{
				"page":           {"invalid"},
				"pageSize":       {"invalid"},
				"entityTypeIds":  {"invalid"},
				"matchAllTags":   {"invalid"},
				"filterChildren": {"invalid"},
			},
		},
		{
			name:      "asset ID search",
			params:    url.Values{"q": {"#123-456"}},
			wantAsset: repo.AssetID(123456),
		},
		{
			name:       "non-asset hash search",
			params:     url.Values{"q": {"#not-an-asset"}},
			wantSearch: "#not-an-asset",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got := extractEntityQuery(httptest.NewRequest(http.MethodGet, "/?"+tt.params.Encode(), nil))
			if got.Page != -1 || got.PageSize != -1 {
				t.Errorf("pagination = (%d, %d), want (-1, -1)", got.Page, got.PageSize)
			}
			if got.Search != tt.wantSearch || got.AssetID != tt.wantAsset {
				t.Errorf("search/asset ID = (%q, %v), want (%q, %v)", got.Search, got.AssetID, tt.wantSearch, tt.wantAsset)
			}
			if got.IsLocation != nil || len(got.EntityTypeIDs) != 0 || got.MatchAllTags || got.FilterChildren || got.OrderDirection != "" {
				t.Errorf("unexpected optional filters: %+v", got)
			}
		})
	}
}

func TestProductSearchValidISDNRoutesExclusivelyToISDN(t *testing.T) {
	// These globals must be replaced serially: ISDN creates its own client using
	// DefaultTransport, while the other providers use barcodeHTTPClient.
	for _, tt := range []struct {
		name       string
		barcode    string
		status     int
		wantStatus int
	}{
		{name: "278 product", barcode: "2784702901978", status: http.StatusOK, wantStatus: http.StatusOK},
		{name: "279 product", barcode: "2790000000008", status: http.StatusOK, wantStatus: http.StatusOK},
		{name: "not found does not fall back", barcode: "2784702901978", status: http.StatusNotFound, wantStatus: http.StatusNoContent},
		{name: "upstream error does not fall back", barcode: "2784702901978", status: http.StatusServiceUnavailable, wantStatus: http.StatusNoContent},
	} {
		t.Run(tt.name, func(t *testing.T) {
			originalClient, originalTransport := barcodeHTTPClient, http.DefaultTransport
			t.Cleanup(func() {
				barcodeHTTPClient = originalClient
				http.DefaultTransport = originalTransport
			})

			var mu sync.Mutex
			var isdnRequests, otherRequests []string
			response := func(r *http.Request, status int, body string) *http.Response {
				return &http.Response{
					StatusCode: status,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(body)),
					Request:    r,
				}
			}
			barcodeHTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				mu.Lock()
				otherRequests = append(otherRequests, r.URL.String())
				mu.Unlock()
				return response(r, http.StatusNotFound, ""), nil
			})}
			http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				mu.Lock()
				isdnRequests = append(isdnRequests, r.URL.String())
				mu.Unlock()
				if r.Method != http.MethodGet || r.URL.String() != "https://isdn.jp/xml/"+tt.barcode {
					t.Errorf("unexpected ISDN request: %s %s", r.Method, r.URL)
					return response(r, http.StatusNotFound, ""), nil
				}
				body := fmt.Sprintf(`<isdn><item key="%s"><product-name>ISDN-only product</product-name><publisher-name>Test publisher</publisher-name></item></isdn>`, tt.barcode)
				return response(r, tt.status, body), nil
			})

			// Enable the optional provider too, so an accidental non-ISDN fan-out
			// cannot hide behind a missing Barcode Spider token.
			handler := (&V1Controller{}).HandleProductSearchFromBarcode(config.BarcodeAPIConf{
				TokenBarcodespider: "test-token",
			})
			recorder := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodGet, "/?productEAN="+tt.barcode, nil)
			if err := handler(recorder, request); err != nil {
				t.Fatalf("handler returned an error: %v", err)
			}
			if recorder.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", recorder.Code, tt.wantStatus, recorder.Body.String())
			}

			mu.Lock()
			defer mu.Unlock()
			if len(isdnRequests) != 1 {
				t.Errorf("ISDN requests = %v, want exactly one", isdnRequests)
			}
			if len(otherRequests) != 0 {
				t.Errorf("valid ISDN contacted non-ISDN providers: %v", otherRequests)
			}
			if tt.wantStatus == http.StatusOK {
				var products []repo.BarcodeProduct
				if err := json.Unmarshal(recorder.Body.Bytes(), &products); err != nil {
					t.Fatalf("decode response: %v", err)
				}
				if len(products) != 1 {
					t.Fatalf("products = %+v, want exactly one ISDN product", products)
				}
				product := products[0]
				if product.SearchEngineName != "isdn.jp" || product.Barcode != tt.barcode || product.Item.Name != "ISDN-only product" || product.Manufacturer != "Test publisher" {
					t.Errorf("unexpected ISDN product: %+v", product)
				}
			}
		})
	}
}
