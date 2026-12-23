--[[
  Claude Bridge — per-photo fields shown in the Library Metadata panel (tagset "Claude Bridge", or
  "All Plug-in Metadata"). The user sets them on one photo or a selection; the bridge reads them and Claude uses them.

  - style: how far Claude may push the edit (creative level). Empty = Polished, the default level.
  - look:  the preset Claude starts from (its name, as in the Presets panel).
  - notes: free text for Claude ("keep the turquoise", "rider sharp, sky dramatic").

  Values live only in the catalog (the SDK cannot write plugin fields to XMP). style and look are searchable
  (smart collections) and browsable (Library filter), so they stay under 511 bytes; notes is not, so it can be longer.
]]

return {
  metadataFieldsForPhotos = {
    {
      id = 'style',
      title = 'Claude style',
      dataType = 'enum',
      values = {
        { value = nil, title = 'Default (Polished)' },
        { value = 'natural', title = 'Natural' },
        { value = 'polished', title = 'Polished' },
        { value = 'editorial', title = 'Editorial' },
        { value = 'bold', title = 'Bold' },
        { value = 'artistic', title = 'Artistic' },
      },
      searchable = true,
      browsable = true,
    },
    {
      id = 'look',
      title = 'Claude look',
      dataType = 'string',
      searchable = true,
      browsable = true,
    },
    {
      id = 'notes',
      title = 'Claude notes',
      dataType = 'string',
    },
  },

  schemaVersion = 1,
}
