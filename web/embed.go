// Package web embeds the built frontend.
package web

import "embed"

// Dist is the frontend build output (web/dist).
//
//go:embed all:dist
var Dist embed.FS
