package repo

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestEntityRepository_GetManyByGroupPreservesLocationOverrides(t *testing.T) {
	ctx := context.Background()
	f := newLocationFixture(t, "bulk-location-overrides")
	parent, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: testParentName, EntityTypeID: f.itemType, ParentID: f.attic.ID,
	})
	require.NoError(t, err)
	overridden, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: "Overridden", EntityTypeID: f.itemType, ParentID: parent.ID, LocationID: f.basement.ID,
	})
	require.NoError(t, err)
	inheriting, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: "Inheriting", EntityTypeID: f.itemType, ParentID: parent.ID,
	})
	require.NoError(t, err)
	// A descendant follows the same parent-chain semantics as the single read.
	grandchild, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: "Grandchild", EntityTypeID: f.itemType, ParentID: overridden.ID,
	})
	require.NoError(t, err)
	ids := []uuid.UUID{grandchild.ID, overridden.ID, inheriting.ID, parent.ID}
	items, err := tRepos.Entities.GetManyByGroup(ctx, f.gid, ids)
	require.NoError(t, err)
	require.Len(t, items, len(ids))
	for i, id := range ids {
		one, err := tRepos.Entities.GetOneByGroup(ctx, f.gid, id)
		require.NoError(t, err)
		assert.Equal(t, id, items[i].ID)
		assert.Equal(t, one.LocationID, items[i].LocationID)
		require.NotNil(t, items[i].Location)
		assert.Equal(t, one.Location.ID, items[i].Location.ID)
	}
	assert.Equal(t, f.basement.ID, items[1].Location.ID)
	require.NotNil(t, items[1].LocationID)
	assert.Equal(t, f.basement.ID, *items[1].LocationID)
	assert.Nil(t, items[2].LocationID)
	_, err = tRepos.Entities.GetManyByGroup(ctx, uuid.New(), []uuid.UUID{overridden.ID})
	require.Error(t, err, "batch reads must remain group-scoped")
}

func TestEntityRepository_PatchBulkFieldsAndLocationOverrides(t *testing.T) {
	ctx := context.Background()
	f := newLocationFixture(t, "bulk-patch-location-overrides")
	parent, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: testParentName, EntityTypeID: f.itemType, ParentID: f.attic.ID,
	})
	require.NoError(t, err)
	child, err := tRepos.Entities.Create(ctx, f.gid, EntityCreate{
		Name: testChildName, EntityTypeID: f.itemType, ParentID: parent.ID,
	})
	require.NoError(t, err)
	name := "Bulk renamed"
	fields := []EntityFieldData{{Name: "Bulk Field", Type: "text", TextValue: "saved"}}
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{
		ExpectedUpdatedAt: &child.UpdatedAt, Name: &name, Fields: &fields, LocationID: f.basement.ID,
	}))
	updated, err := tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	assert.Equal(t, name, updated.Name)
	require.NotNil(t, updated.Parent)
	assert.Equal(t, parent.ID, updated.Parent.ID, "location-only patch must retain containment")
	require.NotNil(t, updated.LocationID)
	assert.Equal(t, f.basement.ID, *updated.LocationID)
	require.Len(t, updated.Fields, 1)
	assert.Equal(t, "saved", updated.Fields[0].TextValue)

	// Stale combined patches must not change either placement or custom fields.
	staleFields := []EntityFieldData{{Name: "Wrong", Type: "text", TextValue: "stale"}}
	err = tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{
		ExpectedUpdatedAt: &child.UpdatedAt, ParentID: &f.attic.ID, Fields: &staleFields,
	})
	require.ErrorIs(t, err, ErrEntityChanged)
	after, err := tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	assert.Equal(t, updated.Parent.ID, after.Parent.ID)
	assert.Equal(t, updated.LocationID, after.LocationID)
	assert.Equal(t, updated.Fields, after.Fields)

	// An unrelated patch preserves an override, while moving directly under a
	// location clears it and explicit zero removes placement altogether.
	notes := "unrelated edit"
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{Notes: &notes}))
	after, err = tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	assert.Equal(t, updated.LocationID, after.LocationID)
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{ParentID: &f.attic.ID}))
	after, err = tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	assert.Nil(t, after.LocationID)
	require.NotNil(t, after.Location)
	assert.Equal(t, f.attic.ID, after.Location.ID)

	// Recreate an override before testing the unplaced-item operation.
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{
		ParentID: &parent.ID, LocationID: f.basement.ID,
	}))
	noParent := uuid.Nil
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{ParentID: &noParent}))
	after, err = tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	assert.Nil(t, after.Parent)
	assert.Nil(t, after.Location)
	assert.Nil(t, after.LocationID)

	// An explicitly absent parent is not the current parent when combined with
	// locationId: normalize into direct location parenting, without an override.
	require.NoError(t, tRepos.Entities.Patch(ctx, f.gid, child.ID, EntityPatch{
		ParentID: &noParent, LocationID: f.basement.ID,
	}))
	after, err = tRepos.Entities.GetOneByGroup(ctx, f.gid, child.ID)
	require.NoError(t, err)
	require.NotNil(t, after.Parent)
	assert.Equal(t, f.basement.ID, after.Parent.ID)
	assert.Nil(t, after.LocationID)
}
