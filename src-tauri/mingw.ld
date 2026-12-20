/* Tauri's manifest includes the MinGW defaults. Keep all other resources. */
SECTIONS {
    /DISCARD/ : { *default-manifest.o(.rsrc) }
}
INSERT BEFORE .rsrc;
