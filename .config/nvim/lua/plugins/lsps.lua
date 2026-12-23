-- .config/nvim/lua/plugins/lsps.lua
--
-- File for LSPs
--
-- last update: 2026.12.23.

local custom = require("custom") -- ~/.config/nvim/lua/custom/init.lua
local tools = require("tools") -- ~/.config/nvim/lua/tools.lua

-- returns `false` on low-performance machines (used for `enabled`)
local function enabled_unless_low_perf()
	return not tools.system.low_perf()
end

return {
	-- disable the whole LSP stack on low-performance machines
	-- (these specs are provided by LazyVim; merging `enabled=false` removes them)
	{
		"neovim/nvim-lspconfig",
		enabled = enabled_unless_low_perf,
		opts = {
			-- options for `vim.diagnostic.config()`, merged into LazyVim's defaults
			--
			-- NOTE: virtual lines on the current line, virtual text on the other lines
			-- (`current_line` is refreshed on CursorHold since nvim 0.13, see 'updatetime')
			diagnostics = {
				virtual_text = {
					current_line = false, -- all lines except the current one
				},
				virtual_lines = {
					source = "if_many",
					current_line = true,
				},
				signs = {
					-- NOTE: set all four: this is a list, so it replaces LazyVim's as a whole
					text = {
						[vim.diagnostic.severity.ERROR] = "✗",
						[vim.diagnostic.severity.WARN] = "!",
						[vim.diagnostic.severity.INFO] = LazyVim.config.icons.diagnostics.Info,
						[vim.diagnostic.severity.HINT] = LazyVim.config.icons.diagnostics.Hint,
					},
				},
				float = {
					source = "if_many",
					border = "rounded",
				},
			},
		},
	},

	{
		"mason-org/mason.nvim",
		enabled = enabled_unless_low_perf,
		opts = function(_, opts)
			opts.ui = { border = "rounded" }

			-- install debuggers from: .config/nvim/lua/custom/debuggers.lua
			--
			-- NOTE: dedup, because LazyVim extras may request the same ones (eg. `delve`, `codelldb`)
			-- and mason throws an error when a missing package is requested twice
			vim.list_extend(opts.ensure_installed, custom.installable_debugger_names())
			opts.ensure_installed = LazyVim.dedup(opts.ensure_installed)
		end,
	},
	{
		"mason-org/mason-lspconfig.nvim",
		enabled = enabled_unless_low_perf,
		-- NOTE: do not call `setup()` here: LazyVim does, with the servers to exclude
	},

	-- dim unused things
	{
		"zbirenbaum/neodim",
		enabled = enabled_unless_low_perf, -- needs LSP
		event = "LspAttach",
		config = function()
			require("neodim").setup({
				alpha = 0.75,
				blend_color = "#000000",
				hide = {
					signs = true,
					underline = true,
					virtual_text = true,
				},
				regex = {
					"[uU]nused",
					"[nN]ever [rR]ead",
					"[nN]ot [rR]ead",
				},
				priority = 128,
				disable = {},
			})
		end,
		ft = {
			"c",
			"clojure",
			"cpp",
			"elixir",
			"erlang",
			"fennel",
			"gleam",
			"go",
			"janet",
			"lua",
			"nim",
			"python",
			"ruby",
			"rust",
			"sh",
			"zig",
		},
	},
}
