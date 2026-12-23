-- .config/nvim/lua/plugins/development.lua
--
-- File for plugins for development
--
-- last update: 2026.12.23.

------------------------------------------------
-- imports
--
local custom = require("custom") -- ~/.config/nvim/lua/custom/init.lua
local tools = require("tools") -- ~/.config/nvim/lua/tools.lua

-- returns `false` on low-performance machines (used for `enabled`)
local function enabled_unless_low_perf()
	return not tools.system.low_perf()
end

------------------------------------------------
-- global variables
--
-- (for all lispy languages)
local lisps = { "clojure", "fennel", "janet", "lisp", "scheme" }
-- (for conjure)
vim.g["conjure#filetypes"] = lisps
-- (for nvim-parinfer)
vim.g["parinfer_filetypes"] = lisps

return {
	--------------------------------
	--
	-- tools for development
	--

	-- syntax highlighting
	--
	-- NOTE: if needed, install `tree-sitter-cli` with :Mason.
	{
		"nvim-treesitter/nvim-treesitter",
		opts = function(_, opts)
			-- On low-spec machines, `nvim-treesitter` (main branch) compiles every
			-- parser in `ensure_installed` from C source at startup — each spawns a
			-- `cc1` process that eats CPU/memory. So we install nothing and rely only
			-- on the parsers Neovim already ships prebuilt (c/lua/vim/markdown/...).
			-- Filetypes without a prebuilt parser fall back to regex syntax.
			if tools.system.low_perf() then
				opts.ensure_installed = {}
				opts.highlight = { enable = true }
				opts.indent = { enable = false }
				opts.folds = { enable = false }
				return
			end
			-- https://github.com/nvim-treesitter/nvim-treesitter/blob/main/SUPPORTED_LANGUAGES.md
			vim.list_extend(opts.ensure_installed or {}, {
				"asm",
				"bash",
				"c",
				"clojure",
				"cmake",
				"comment",
				"cpp",
				"css",
				"csv",
				"dart",
				"diff",
				"dockerfile",
				"eex",
				"elixir",
				"erlang",
				"fennel",
				"fish",
				"git_config",
				"git_rebase",
				"gitattributes",
				"gitcommit",
				"gitignore",
				"gleam",
				"go",
				"gomod",
				"gosum",
				"gotmpl",
				"gowork",
				"gpg",
				"heex",
				"html",
				"http",
				"ini",
				"janet_simple",
				"java",
				"javadoc",
				"javascript",
				"jq",
				"jsdoc",
				"json",
				"json5",
				"kotlin",
				"latex",
				"llvm",
				"lua",
				"luadoc",
				"luap",
				"make",
				"markdown",
				"markdown_inline",
				"mermaid",
				"meson",
				"nasm",
				"nginx",
				"nim",
				"nim_format_string",
				"nix",
				"perl",
				"php",
				"printf",
				"proto",
				"python",
				"query",
				"regex",
				"ruby",
				"rust",
				"scss",
				"sql",
				"ssh_config",
				"strace",
				"swift",
				"toml",
				"tsv",
				"tsx",
				"typescript",
				"vim",
				"vimdoc",
				"xml",
				"yaml",
				"zig",
				"zsh",
			})
			opts.highlight = { enable = true }
			opts.rainbow = {
				enable = true,
				query = "rainbow-parens",
				strategy = require("rainbow-delimiters").strategy.global,
			}
		end,
	},
	-- `:TSContext toggle` for toggling
	{ "nvim-treesitter/nvim-treesitter-context", enabled = enabled_unless_low_perf },

	-- auto completion
	--
	-- (blink.cmp)
	{
		"saghen/blink.cmp",
		opts = {
			completion = {
				menu = { border = "rounded" },
				documentation = { window = { border = "rounded" } },
			},
		},
	},

	-- auto pairs
	--
	-- (mini.pairs)
	{
		"nvim-mini/mini.pairs",
		opts = {
			-- not to close pairs in command, search mode
			modes = { insert = true, command = false, terminal = false },
		},
	},

	-- annotation
	-- NOTE: enable 'coding.neogen' with :LazyExtras

	-- code generation & completion
	--
	-- NOTE: 'github/copilot.vim' is enabled in ./genai.lua

	-- screenshot codeblocks
	{
		"michaelrommel/nvim-silicon",
		lazy = true,
		cmd = "Silicon",
		config = function()
			require("silicon").setup({
				-- NOTE: $ silicon --list-fonts
				font = "JetBrainsMono Nerd Font Mono=20;Nanum Gothic;Noto Color Emoji",
				-- NOTE: $ silicon --list-themes
				theme = "Visual Studio Dark+",
				background = "#000000",
				no_round_corner = true,
				no_window_controls = true,
				tab_width = 2,
				shadow_blur_radius = 0,
				output = function()
					return "./silicon_" .. os.date("!%Y-%m-%dT%H-%M-%S") .. ".png"
				end,
			})
		end,
		cond = function()
			-- NOTE: $ cargo install silicon
			return vim.fn.executable("silicon") == 1
		end,
	},

	-- symbol outlines (needs LSP)
	{
		"hedyhli/outline.nvim",
		enabled = enabled_unless_low_perf,
		lazy = true,
		cmd = { "Outline", "OutlineOpen" },
		keys = { { "<leader>to", "<cmd>Outline<CR>", desc = "symbols outline: Toggle" } },
		opts = {},
	},

	-- breadcrumbs
	{
		"Bekaboo/dropbar.nvim",
	},

	-- snippets
	-- NOTE: 'coding.luasnip' is enabled in ../extras.lua

	-- split/join blocks of code (<space>m - toggle, <space>j - join, <space>s - split)
	{
		"Wansmer/treesj",
		enabled = enabled_unless_low_perf,
		config = function()
			require("treesj").setup({
				max_join_length = 240,
			})
		end,
		dependencies = { "nvim-treesitter" },
	},

	-- formatting
	{
		-- cs'" => change ' to " / ds" => remove " / ysiw" => wrap text object with " / yss" => wrap line with "
		"kylechui/nvim-surround",
		event = "VeryLazy",
		config = function()
			require("nvim-surround").setup({})
		end,
	},
	{ "tpope/vim-ragtag" }, -- TAG + <ctrl-x> + @, !, #, $, /, <space>, <cr>, ...
	-- auto-detect indentation (Lua replacement for tpope/vim-sleuth)
	{
		"NMAC427/guess-indent.nvim",
		event = { "BufReadPre", "BufNewFile" },
		opts = {},
	},
	{
		"HiPhish/rainbow-delimiters.nvim",
		enabled = enabled_unless_low_perf,
		config = function()
			require("rainbow-delimiters.setup").setup({
				strategy = {
					[""] = require("rainbow-delimiters").strategy["global"],
				},
				query = {
					[""] = "rainbow-delimiters",
					vim = "rainbow-disabled", -- FIXME: new vim parser not supported, remove this line after fixed
				},
			})
		end,
	},

	-- code actions (needs LSP)
	{
		"aznhe21/actions-preview.nvim",
		enabled = enabled_unless_low_perf,
		config = function()
			require("actions-preview").setup({
				diff = {
					algorithm = "patience",
					ignore_whitespace = true,
				},
				backend = { "nui", "snacks" },
			})
		end,
	},

	-- debug adapter
	{
		"mfussenegger/nvim-dap",
		enabled = enabled_unless_low_perf,
		lazy = true,
		config = function()
			-- dap sign icons and colors (using extmark signs instead of deprecated vim.fn.sign_define)
			local dap = require("dap")
			dap.defaults.fallback.sign = {
				breakpoint = { text = "•", texthl = "DiagnosticError" },
				stopped = {
					text = "",
					texthl = "DiagnosticInfo",
					linehl = "DiagnosticUnderlineInfo",
					numhl = "DiagnosticInfo",
				},
				breakpoint_rejected = { text = "", texthl = "DiagnosticHint" },
			}
		end,
	},
	{
		"jay-babu/mason-nvim-dap.nvim",
		enabled = enabled_unless_low_perf,
		config = function()
			require("mason-nvim-dap").setup({
				ensure_installed = custom.installable_debugger_names(), -- NOTE: .config/nvim/lua/custom/debuggers_sample.lua
				automatic_installation = false,
			})
		end,
	},
	{
		"rcarriga/nvim-dap-ui",
		enabled = enabled_unless_low_perf,
		config = function()
			local dap, dapui = require("dap"), require("dapui")
			dapui.setup({})

			-- auto toggle debug UIs
			dap.listeners.after.event_initialized["dapui_config"] = function()
				if not tools.ui.is_mouse_enabled() then
					tools.ui.toggle_mouse()
				end
				dapui.open()
			end
			dap.listeners.before.event_terminated["dapui_config"] = dapui.close
			dap.listeners.before.event_exited["dapui_config"] = dapui.close
		end,
		dependencies = { "mfussenegger/nvim-dap", "nvim-neotest/nvim-nio" },
	},
	{
		"theHamsta/nvim-dap-virtual-text",
		enabled = enabled_unless_low_perf,
		config = function()
			require("nvim-dap-virtual-text").setup({ commented = true })
		end,
	},

	-- lint
	{
		"mfussenegger/nvim-lint",
		event = "LazyFile",
		opts = {
			events = { "BufWritePost", "BufReadPost", "InsertLeave" },
			linters_by_ft = custom.linters(), -- .config/nvim/lua/custom/linters_sample.lua
		},
		-- loaded only when the `linter` feature is on, and not on low-perf machines
		cond = custom.features().linter and not tools.system.low_perf(),
	},

	-- visualize LSP hierarchies (needs LSP)
	{
		"retran/meow.yarn.nvim",
		enabled = enabled_unless_low_perf,
		dependencies = { "MunifTanjim/nui.nvim" },
		config = function()
			require("meow.yarn").setup({})
		end,
	},

	--------------------------------
	--
	-- programming languages
	--

	-- bash
	-- NOTE: install bash-language-server via Mason (:MasonInstall bash-language-server)

	-- clojure
	-- NOTE: enable 'lang.clojure' with :LazyExtras

	-- gleam
	-- NOTE: enable 'lang.gleam' with :LazyExtras

	-- golang
	-- NOTE: enable 'lang.go' with :LazyExtras

	-- <lispy languages>
	--
	-- for auto completion: <C-x><C-o>
	-- for evaluating: \ee (current form / selection), \er (root form), \eb (current buffer), ...
	-- for controlling log buffer: \ls (horizontal), \lv (vertical), \lt (new tab), \lq (close all tabs), ...
	{ "Olical/conjure" },
	-- structural editing for lisps (Treesitter-based, Lua)
	--
	-- W/B/E/gE : move by element
	-- (, ) : jump to parent form head/tail; T : top-level form head
	-- >), <) : slurp/barf forwards
	-- <(, >( : slurp/barf backwards
	-- see :h nvim-paredit for the full keymap set
	{
		"julienvincent/nvim-paredit",
		ft = lisps,
		dependencies = { "nvim-treesitter/nvim-treesitter" },
		config = function()
			require("nvim-paredit").setup({
				filetypes = lisps,
			})
		end,
	},
	{
		"gpanders/nvim-parinfer",
		ft = lisps,
	},
	-- (fennel)
	{
		"atweiden/vim-fennel",
		config = function()
			vim.g["fennel_highlight_compiler"] = 1
			vim.g["fennel_highlight_aniseed"] = 1
			vim.g["fennel_highlight_lume"] = 1
		end,
		ft = { "fennel" },
	},
	{
		"Olical/nfnl", -- for `.nfnl.fnl`: https://github.com/Olical/nfnl#configuration
		ft = { "fennel" },
	},
	-- (janet)
	{
		"janet-lang/janet.vim",
		config = function()
			vim.g["conjure#filetype#janet"] = "conjure.client.janet.stdio"
		end,
		ft = { "janet" },
	},

	-- (nim)
	{
		"alaviss/nim.nvim",
		ft = { "nim" },
	},

	-- (openscad)
	--
	-- :OpenscadExecFile, :OpenscadJustfile, ...
	{
		"salkin-mada/openscad.nvim",
		config = function()
			vim.g.openscad_load_snippets = true
			vim.g.openscad_cheatsheet_toggle_key = "<Enter>" -- enter: cheatsheet

			require("openscad")
		end,
		dependencies = { "L3MON4D3/LuaSnip", "folke/snacks.nvim" },
		cond = tools.system.is_macos(),
	},

	-- (python)
	-- NOTE: enable 'lang.python' with :LazyExtras

	-- (ruby)
	-- NOTE: enable 'lang.ruby' with :LazyExtras

	-- (rust)
	-- NOTE: enable 'lang.rust' with :LazyExtras

	-- (sql)
	-- NOTE: enable 'lang.sql' with :LazyExtras

	-- (zig)
	-- NOTE: enable 'lang.zig' with :LazyExtras
}
