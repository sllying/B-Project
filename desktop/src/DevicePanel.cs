using System;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace BProject.Desktop
{
    // One scrollable step with a persistent status and a shared keyboard-accessible footer.
    internal sealed class DevicePanel : TableLayoutPanel
    {
        private readonly TableLayoutPanel fields = new TableLayoutPanel();
        private readonly TableLayoutPanel footer = new TableLayoutPanel();
        private readonly Label status;
        private readonly Button stop;
        private readonly MainForm form;
        private int secondary;
        private Control first;

        internal DevicePanel(MainForm form, string heading, string message)
        {
            this.form = form;
            Font = form.Font;
            Dock = DockStyle.Fill;
            Padding = new Padding(Font.Height);
            ColumnCount = 1;
            ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            RowCount = 4;
            RowStyles.Add(new RowStyle(SizeType.AutoSize));
            RowStyles.Add(new RowStyle(SizeType.AutoSize));
            RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            RowStyles.Add(new RowStyle(SizeType.AutoSize));
            var title = Line(heading);
            title.Font = SystemFonts.CaptionFont;
            Controls.Add(title, 0, 0);
            status = Line(message);
            status.AccessibleName = "当前状态";
            Controls.Add(status, 0, 1);

            var scroll = new Panel { Dock = DockStyle.Fill, AutoScroll = true, TabIndex = 0 };
            fields.Dock = DockStyle.Top;
            fields.AutoSize = true;
            fields.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            fields.ColumnCount = 1;
            fields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            scroll.Controls.Add(fields);
            Controls.Add(scroll, 0, 2);

            footer.ColumnCount = 4;
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            footer.AutoSize = true;
            footer.Dock = DockStyle.Fill;
            footer.TabIndex = 1;
            Controls.Add(footer, 0, 3);
            stop = MakeButton("停止本次操作(&S)");
            stop.Visible = false;
            stop.Click += delegate { form.StopOperation(); };
            footer.Controls.Add(stop, 2, 0);
        }

        private static Label Line(string text)
        {
            return new Label { Text = text, AutoSize = true, UseMnemonic = false,
                Dock = DockStyle.Fill, Padding = new Padding(0, 3, 0, 3) };
        }

        private void AddField(Control field)
        {
            field.TabIndex = fields.RowCount;
            fields.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            fields.Controls.Add(field, 0, fields.RowCount++);
        }

        internal void Explain(string text)
        {
            AddField(Line(text));
        }

        internal TextBox Field(string caption, int limit, int lines = 1, string readOnly = null)
        {
            Explain(caption);
            var input = new TextBox {
                AccessibleName = caption, Dock = DockStyle.Top, MaxLength = limit + 1,
                Multiline = lines > 1, ReadOnly = readOnly != null, Text = readOnly ?? "",
                ScrollBars = lines > 1 ? ScrollBars.Vertical : ScrollBars.None
            };
            if (lines > 1)
            {
                input.Height = (lines + 1) * Font.Height;
                input.KeyDown += delegate(object sender, KeyEventArgs key)
                {
                    if (key.Control && key.KeyCode == Keys.A)
                    {
                        input.SelectAll();
                        key.SuppressKeyPress = true;
                    }
                };
            }
            if (first == null && (!input.ReadOnly || lines > 2)) first = input;
            AddField(input);
            return input;
        }

        internal void Value(string caption, string text)
        {
            Field(caption, text.Length, text.Length > 75 ? 2 : 1, text);
        }

        internal CheckBox Choice(string text)
        {
            var choice = new CheckBox { Text = text, AutoSize = true, Dock = DockStyle.Top };
            AddField(choice);
            return choice;
        }

        private static Button MakeButton(string caption)
        {
            return new Button { Text = caption, AutoSize = true, UseVisualStyleBackColor = true,
                Anchor = AnchorStyles.Left, Padding = new Padding(6, 3, 6, 3) };
        }

        internal void Action(string caption, bool primary, string progress, Func<CancellationToken, Task> run,
            CheckBox approval = null)
        {
            var button = MakeButton(caption);
            button.TabIndex = primary ? 3 : secondary;
            if (approval != null)
            {
                button.Enabled = approval.Checked;
                approval.CheckedChanged += delegate { button.Enabled = approval.Checked; };
            }
            button.Click += delegate { form.Execute(this, progress, run); };
            footer.Controls.Add(button, primary ? 3 : secondary++, 0);
        }

        internal void Local(string caption, bool primary, Action action)
        {
            Action(caption, primary, null, delegate
            {
                action();
                return Task.FromResult(0);
            });
        }

        internal void FocusInput()
        {
            if (first == null || !first.Focus()) SelectNextControl(null, true, true, true, false);
        }

        internal void Notice(string message)
        {
            status.Text = message;
        }

        internal void Busy(bool busy, string message)
        {
            if (message != null) Notice(message);
            fields.Enabled = !busy;
            foreach (Control control in footer.Controls)
                control.Visible = control == stop ? busy : !busy;
            if (busy) stop.Focus();
        }
    }
}
