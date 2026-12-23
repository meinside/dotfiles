-- .config/nvim/lua/config/options.lua
--
-- File for options
--
-- default: https://www.lazyvim.org/configuration/general#options
--
-- last update: 2026.12.23.

vim.g.mapleader = "\\"
vim.g.lazyvim_picker = "fzf" -- FIXME: `snacks` causes weird errors on nvim startup

local opt = vim.opt

-- options different from LazyVim/Neovim defaults
opt.breakat = " "
opt.cindent = true
opt.clipboard:append("unnamedplus")
-- for copying to clipboard remotely
if vim.env.SSH_TTY then
	-- NOTE: not working in local macOS tmux
	vim.g.clipboard = "osc52"
end
opt.cursorlineopt = "screenline,number"
opt.fileencodings = { "ucs-bom", "utf-8", "korea" }
opt.foldlevelstart = 99
opt.formatoptions = "tcrqnlj" -- LazyVim default: "jcroqlnt", :h fo-table
opt.inccommand = "split" -- LazyVim default: "nosplit"
opt.mouse = "" -- disable mouse mode (LazyVim default: "a")
-- NOTE: scrolling: <C-y> and <C-e> by one line, <C-u> and <C-d> by half page, `zz` for centering the cursor
opt.scrolloff = 0 -- LazyVim default: 4
opt.showbreak = "↳"
opt.signcolumn = "auto" -- LazyVim default: "yes"
opt.softtabstop = 2
opt.wrap = true -- LazyVim default: false

-- NOTE: diagnostics are configured in ~/.config/nvim/lua/plugins/lsps.lua
-- (LazyVim overwrites `vim.diagnostic.config()` when nvim-lspconfig loads)
